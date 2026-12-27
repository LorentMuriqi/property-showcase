import { clamp, TAU } from "./geometry";

// Horizontal edges obey tan(elevation) = c cos(bearing - normal).
// Estimate the tangent from a local structure tensor. Voting modulo pi/2
// collects parallel and perpendicular edges together, regardless of height.
export function directions(lum: Uint8Array, w: number) {
  const h = w / 2,
    N = w * h;
  const blur = (data: Float32Array, window: number) => {
    const t = new Float32Array(N);
    for (let y = 0; y < h; y++) {
      let v = 0;
      for (let x = -window; x < w; x++) {
        if (x + window < w) v += data[y * w + x + window];
        if (x > window) v -= data[y * w + x - window - 1];
        if (x >= 0) t[y * w + x] = v / (2 * window + 1);
      }
    }
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let y = -window; y < h; y++) {
        if (y + window < h) v += t[(y + window) * w + x];
        if (y > window) v -= t[(y - window - 1) * w + x];
        if (y >= 0) data[y * w + x] = v / (2 * window + 1);
      }
    }
  };
  const src = Float32Array.from(lum),
    xx = new Float32Array(N),
    yy = new Float32Array(N),
    xy = new Float32Array(N);
  blur(src, 1);
  for (let i = w; i < N - w; i++) {
    const dx = (src[i + 1] - src[i - 1]) * 0.5,
      dy = (src[i + w] - src[i - w]) * 0.5;
    xx[i] = dx * dx;
    yy[i] = dy * dy;
    xy[i] = dx * dy;
  }
  for (const f of [xx, yy, xy]) {
    blur(f, 2);
    blur(f, 2);
  }
  let sin = 0,
    cos = 0,
    n = 0;
  const phase = new Float32Array(N),
    weight = new Float32Array(N);
  for (let y = 6; y < h - 6; y++) {
    const p = (0.5 - (y + 0.5) / h) * Math.PI;
    if (Math.abs(p) < 0.105 || Math.abs(p) > 1.32) continue;
    const speed = Math.sin(p) * Math.cos(p),
      scale = Math.pow(2 * Math.abs(speed), 0.6);
    for (let x = 6; x < w - 6; x++) {
      const i = y * w + x,
        a = xx[i] - yy[i],
        b = 2 * xy[i],
        e = xx[i] + yy[i];
      if (e < 2) continue;
      const linear = Math.sqrt(a * a + b * b) / (e + 1);
      if (linear < 0.62) continue;
      const angle = 0.5 * Math.atan2(b, a),
        cx = Math.cos(angle);
      if (Math.abs(cx) > 0.85) continue;
      const theta = ((x + 0.5) / w - 0.5) * TAU + Math.atan2(cx, Math.sin(angle) * speed);
      const q = scale * Math.min(22, Math.sqrt(e)) * (linear - 0.62);
      phase[i] = theta;
      weight[i] = q;
      cos += q * Math.cos(4 * theta);
      sin += q * Math.sin(4 * theta);
      n += q;
    }
  }
  const phi = Math.atan2(sin, cos) / 4,
    confidence = Math.hypot(sin, cos) / Math.max(n, 1);
  const votes = Array.from({ length: 8 }, () => new Float32Array(230));
  for (let y = 6; y < h - 6; y++) {
    const p = (0.5 - (y + 0.5) / h) * Math.PI;
    const dist = (p > 0 ? 1.25 : -1.5) / Math.tan(p);
    for (let x = 6; x < w - 6; x++) {
      const i = y * w + x;
      if (!weight[i]) continue;
      const a = ((x + 0.5) / w - 0.5) * TAU - phi;
      for (let k = 0; k < 4; k++) {
        const c = Math.cos(a - (k * Math.PI) / 2),
          d = c * dist;
        if (c < 0.22 || d < 0.25 || d > 14) continue;
        const err = Math.sin(phase[i] - phi - (k * Math.PI) / 2);
        if (Math.abs(err) > 0.4) continue;
        const j = Math.round(Math.atan(1.25 / d) * 160);
        votes[2 * k + Number(p < 0)][j] += weight[i] * Math.exp((-err * err) / 0.044) * Math.sqrt(c);
      }
    }
  }
  const kernels = votes.map(v => {
    const result = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++)
      for (let k = -7; k <= 7; k++) result[i] += ((v[i + k] || 0) * Math.exp((-k * k) / 8)) / 5;
    return result;
  });
  return {
    phi,
    confidence,
    at: (i: number, d: number) => {
      const k = Math.round(Math.atan(1.25 / d) * 160);
      const v = kernels[i * 2][k] || 0,
        b = kernels[i * 2 + 1][k] || 0;
      return { ceiling: v, bottom: b };
    },
  };
}

// A distant window, a doorway and a textured tile strip must not expand
// the footprint by themselves. Evaluate the visible perimeter of the
// entire candidate and check whether the depth field agrees with its faces.
export function resolveWalls(
  axis: ReturnType<typeof directions>,
  plane: number[],
  candidate: number[],
  vote: (i: number, d: number) => number,
  neural?: Float32Array,
) {
  const per = plane.length / 4;
  const curves = Array.from({ length: 4 }, (_, i) => {
    const row: { d: number; v: number }[] = [];
    for (let k = 14; k <= 189; k++) {
      const d = 1.25 / Math.tan(k / 160);
      const { ceiling: top, bottom: bot } = axis.at(i, d);
      const c = top / (top + 48),
        b = bot / (bot + 95);
      const val = Math.pow(c, 0.78) * 0.63 + Math.min(c, b) * 0.18 + b * 0.09 + 0.21 * vote(i, d);
      row.push({ d, v: val });
    }
    const list = row
      .filter((p, i) => p.v >= (row[i - 1]?.v || 0) && p.v > (row[i + 1]?.v || 0))
      .sort((a, b) => b.v - a.v)
      .slice(0, 8);
    const prior = candidate[i];
    const v = row[Math.round(Math.atan(1.25 / prior) * 160) - 14]?.v || 0;
    if (!list.some(t => Math.abs(t.d - prior) < 0.04)) list.push({ d: prior, v });
    return list;
  });
  const support = Array.from({ length: 4 }, (_, i) =>
    curves[i]
      .map(item => {
        const d = item.d;
        let ray = 0,
          total = 0;
        for (let j = -Math.round(0.49 * per); j <= 0.49 * per; j++) {
          const k = (per * i + j + plane.length) % plane.length,
            cos = Math.cos((j * TAU) / plane.length);
          const ref = neural?.[k];
          if (!ref || ref < 0.3) continue;
          const diff = Math.log(d / (cos * ref));
          const q = cos * cos;
          total += q;
          ray += q * Math.min(1.75, Math.abs(diff) * (diff > 0 ? 2.3 : 1.6));
        }
        return {
          d,
          v:
            item.v -
            (total > 0
              ? ((0.39 * ray) / total) * (1 - (0.87 * axis.at(i, d).ceiling) / (axis.at(i, d).ceiling + 80))
              : 0) -
            0.14 * Math.max(0, Math.log(d / 6)),
        };
      })
      .sort((a, b) => b.v - a.v),
  );
  const sizes = support.map(v => v[0].d);
  for (let round = 0; round < 3; round++)
    for (let i = 0; i < 4; i++) {
      let max = -Infinity;
      for (const choice of support[i]) {
        const d = choice.d;
        let quality = 0,
          extent = 0;
        const start = -Math.floor((per * Math.atan2(sizes[(i + 3) % 4], d)) / (TAU / 4));
        const stop = Math.floor((per * Math.atan2(sizes[(i + 1) % 4], d)) / (TAU / 4));
        for (let j = start; j <= stop; j++) {
          const col = (per * i + j + plane.length) % plane.length;
          const v = plane[col];
          if (!(v > 0)) continue;
          const delta = Math.log(d / (v * Math.cos((j * TAU) / plane.length)));
          quality += Math.exp((-delta * delta) / 0.012);
          extent++;
        }
        const score =
          choice.v + (extent > 0.16 * per ? (0.18 * quality) / extent : 0) - 0.12 * clamp((d - 7) / 4, 0, 1);
        if (score > max) {
          sizes[i] = d;
          max = score;
        }
      }
    }
  return sizes;
}
