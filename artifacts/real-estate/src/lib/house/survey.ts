import { adjust } from "./adjust";
import { type View, turn, Q, type correspondences } from "./vision";

type Matches = ReturnType<typeof correspondences>;
type Anchor = { u: number; v: number; d: number };
export type Station = { samples?: Anchor[]; id: number; x: number; z: number; offset: number };
export type Baseline = {
  matches: Matches;
  a: View;
  b: View;
  az: number;
  angle: number;
  distance: number;
  score: number;
  count: number;
  spread: number;
};
const quantile = (x: number[], p: number) => x.sort((a, b) => a - b)[Math.floor(p * (x.length - 1))];
const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
const circular = (a: number[]) => Math.atan2(avg(a.map(Math.sin)), avg(a.map(Math.cos)));

// For level cameras the bearings divided by the tangent of elevation are
// points on a common horizontal plane, up to an unknown feature height.
// Their differences have one direction even across a wide opening.
export function baseline(a: View, b: View, hits: Matches, reverse: Matches): Baseline | undefined {
  const seen = new Set(hits.map(t => t.a));
  const matches = hits.concat(reverse.filter(t => !seen.has(t.b)).map(({ a, b }) => ({ a: b, b: a })));
  const rays = matches
    .filter(({ a: p, b: q }) => p.y * q.y > 0 && Math.min(Math.abs(p.y), Math.abs(q.y)) > 0.026)
    .map(({ a: p, b: q }) => {
      const m = 1 / Math.abs(Math.tan(p.y)),
        n = 1 / Math.abs(Math.tan(q.y));
      return {
        u: p.x,
        v: q.x,
        ax: m * Math.sin(p.x),
        az: -m * Math.cos(p.x),
        bx: n * Math.sin(q.x),
        bz: -n * Math.cos(q.x),
        ceil: p.y > 0,
        pt: Math.max(Math.abs(p.y), Math.abs(q.y)),
      };
    });
  if (rays.length < 12) return;
  // Bound pairwise voting on highly repetitive or nearly duplicate frames.
  if (rays.length > 120) rays.length = 120;
  const results: Baseline[] = [];
  for (let k = 0; k < 4; k++) {
    let best: Baseline | undefined;
    for (let bias = -0.09; bias < 0.091; bias += 0.009) {
      const az = turn(b.angle - a.angle + k * Q + bias);
      const sn = Math.sin(az),
        cs = Math.cos(az);
      const rows = rays
        .map(t => {
          const x = t.ax - (cs * t.bx - sn * t.bz),
            z = t.az - (sn * t.bx + cs * t.bz);
          return { t, dir: Math.atan2(x, -z), length: Math.hypot(x, z) };
        })
        .filter(r => r.length > 0.36 && r.length < 18);
      let peak = -1,
        centre = 0;
      for (const r of rows) {
        let w = 0;
        for (const p of rows) {
          const delta = turn(r.dir - p.dir);
          if (Math.abs(delta) < 0.155) w += 1 / (1 + (delta / 0.07) ** 2);
        }
        if (w > peak) {
          peak = w;
          centre = r.dir;
        }
      }
      if (peak < 6) continue;
      const kept = rows.filter(r => Math.abs(turn(r.dir - centre)) < 0.112);
      const angle = circular(kept.map(r => r.dir));
      const spread = Math.min(
        ...["u", "v"].map(
          axis =>
            new Set(kept.map(r => Math.floor(((r.t[axis as "u" | "v"] + Math.PI) * 12) / (4 * Q)))).size,
        ),
      );
      const score = peak / (1 + Math.abs(bias) * 1.5);
      if (best && score < best.score) continue;
      const measures = kept.filter(r => r.t.pt > 0.11).map(r => r.length * (r.t.ceil ? 1.43 : 1.3));
      if (measures.length < 6) continue;
      const lo = quantile(measures, 0.15);
      const near = measures.filter(d => d > lo * 0.78 && d < lo * 1.19);
      if (near.length < 3) continue;
      const distance = 0.5 * lo + 0.5 * quantile(near, 0.43);
      best = { a, b, angle, az, score, distance, matches, count: kept.length, spread };
    }
    if (best) results.push(best);
  }
  results.sort((a, b) => b.score - a.score);
  const [top, second] = results;
  if (!top || (second && second.score > 0.69 * top.score)) return;
  return top;
}

export function chain(
  views: View[],
  edges: Baseline[],
  patches?: Map<number, Uint8Array>,
): Station[] | undefined {
  const sorted = edges
    .filter(t => t.count >= 10 && t.score >= 7 && t.spread >= 3 && t.distance < 4.4)
    .sort((a, b) => b.score - a.score || a.a.hash.localeCompare(b.a.hash));
  const origin = views.slice().sort((a, b) => a.hash.localeCompare(b.hash))[0];
  let verified = 0;
  const stations = new Map<View, Station>([[origin, { id: origin.id, x: 0, z: 0, offset: origin.angle }]]);
  while (stations.size < views.length) {
    const edge = sorted.find(e => stations.has(e.a) !== stations.has(e.b));
    if (!edge) return;
    const forward = stations.has(edge.a);
    const from = stations.get(forward ? edge.a : edge.b)!,
      v = forward ? edge.b : edge.a;
    const raw = turn(from.offset + (forward ? edge.az : -edge.az));
    const correction = v.angle + Q * Math.round((raw - v.angle) / Q) - raw;
    const offset = turn(raw + 0.74 * correction);
    const axis = (forward ? from.offset : raw + Math.PI) + edge.angle + 0.37 * correction;
    const d = edge.distance;
    const x = from.x + d * Math.sin(axis),
      z = from.z - d * Math.cos(axis);
    const t = { id: v.id, x, z, offset };
    const a = patches?.get(from.id),
      b = patches?.get(v.id);
    if (a && b) {
      const delta = register(from, t, a, b);
      if (
        delta.best > 3.2 &&
        delta.count >= 6 &&
        delta.count >= delta.n * 0.34 &&
        Math.hypot(delta.x, delta.z) < d * 0.24
      ) {
        t.x += delta.x;
        t.z += delta.z;
        verified++;
      }
    }
    stations.set(v, t);
  }
  if (patches && verified < (views.length - 1) * 0.5) return;
  const raw = views.map(v => stations.get(v)!);
  const fit = adjust(raw, sorted);
  const result = fit?.stations ?? raw;
  for (const [i, v] of views.entries()) stations.set(v, result[i]);
  // Reject a layout if independent loop observations disagree, if a camera
  // folds onto another or if the motion cannot constrain both floor axes.
  for (const e of sorted) {
    const a = stations.get(e.a)!,
      b = stations.get(e.b)!;
    const da = Math.abs(turn(b.offset - a.offset - e.az));
    const residual = Math.hypot(
      b.x - a.x - e.distance * Math.sin(e.angle + a.offset),
      b.z - a.z + e.distance * Math.cos(e.angle + a.offset),
    );
    if (da > 0.19 || residual > 0.34 + 0.23 * e.distance) return;
    const dx = b.x - a.x,
      dz = b.z - a.z;
    for (const { a: p, b: q } of e.matches) {
      if (p.y * q.y <= 0 || Math.min(Math.abs(p.y), Math.abs(q.y)) < 0.051) continue;
      const m = 1 / Math.abs(Math.tan(p.y)),
        n = 1 / Math.abs(Math.tan(q.y));
      const x = m * Math.sin(a.offset + p.x) - n * Math.sin(b.offset + q.x),
        z = -m * Math.cos(a.offset + p.x) + n * Math.cos(b.offset + q.x);
      const scale = (x * dx + z * dz) / (x * x + z * z);
      if (!(scale > 0.08 && scale < 1.61) || Math.hypot(x * scale - dx, z * scale - dz) > 0.095 * e.distance)
        continue;
      (a.samples ??= []).push({ u: p.x, v: p.y, d: scale / Math.abs(Math.sin(p.y)) });
      (b.samples ??= []).push({ u: q.x, v: q.y, d: scale / Math.abs(Math.sin(q.y)) });
    }
  }
  const span = (k: "x" | "z") => Math.max(...result.map(v => v[k])) - Math.min(...result.map(v => v[k]));
  if (Math.min(span("x"), span("z")) < 2.2 || Math.max(span("x"), span("z")) < 4) return;
  if (result.some((a, i) => result.slice(i + 1).some(b => Math.hypot(a.x - b.x, a.z - b.z) < 0.33))) return;
  return result;
}

// Rectify a small patch of the floor around each tripod with the same
// nominal eye height as the depth estimator. A match must be repeatable
// across several independent patches before it can refine the baseline.
export function floorPatch(frame: import("./vision").Frame) {
  const { width: w, pixels } = frame,
    n = 144,
    values = new Uint8Array(n * n);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const x = (i + 0.5 - n / 2) * 0.04,
        z = (j + 0.5 - n / 2) * 0.04;
      const u = (0.5 + Math.atan2(x, -z) / (Q * 4)) * w,
        v = (0.5 + Math.atan2(1.3, Math.hypot(x, z)) / Math.PI) * w * 0.5;
      const k = 4 * (Math.floor(v) * w + (Math.floor(u) % w));
      values[j * n + i] = (pixels[k] + 2 * pixels[k + 1] + pixels[k + 2]) >> 2;
    }
  return values;
}
function register(a: Station, b: Station, first: Uint8Array, second: Uint8Array) {
  const n = 144;
  const at = (p: Station, t: Uint8Array, x: number, z: number) => {
    const dx = x - p.x,
      dz = z - p.z;
    const u = Math.floor(n / 2 + (dx * Math.cos(p.offset) + dz * Math.sin(p.offset)) / 0.04);
    const v = Math.floor(n / 2 + (-dx * Math.sin(p.offset) + dz * Math.cos(p.offset)) / 0.04);
    return u >= 0 && v >= 0 && u < n && v < n ? t[u + n * v] : 0;
  };
  const mx = (a.x + b.x) / 2,
    mz = (a.z + b.z) / 2;
  const w = 96;
  const A = new Uint8Array(w * w),
    B = new Uint8Array(w * w);
  for (let i = 0; i < w * w; i++) {
    const x = mx + ((i % w) - w / 2) * 0.04,
      z = mz + (Math.floor(i / w) - w / 2) * 0.04;
    A[i] = at(a, first, x, z);
    B[i] = at(b, second, x, z);
  }
  const peaks: { dx: number; dz: number; score: number }[] = [];
  const maxShift = 10;
  for (let v = 13; v <= 75; v += 9)
    for (let u = 13; u <= 75; u += 9) {
      const k = v * w + u;
      let best = 0.66,
        dx = 0,
        dz = 0;
      for (let j = -maxShift; j <= maxShift; j++)
        for (let i = -maxShift; i <= maxShift; i++) {
          let x = 0,
            y = 0,
            xx = 0,
            yy = 0,
            xy = 0,
            hits = 0;
          for (let q = k; q < k + w * 9; q += w)
            for (let h = q; h < q + 9; h++) {
              const l = A[h],
                r = B[h + i + j * w];
              if (!l || !r) continue;
              x += l;
              y += r;
              xx += l * l;
              yy += r * r;
              xy += r * l;
              hits++;
            }
          if (hits < 70 || Math.abs(x - y) > hits * 32) continue;
          const div = Math.sqrt(Math.max(0, xx - (x * x) / hits) * Math.max(0, yy - (y * y) / hits));
          if (div < hits * 17) continue;
          const value = (xy - (x * y) / hits) / div;
          if (value > best) {
            best = value;
            dx = -i;
            dz = -j;
          }
        }
      if (best > 0.66) peaks.push({ dx, dz, score: best });
    }
  let best = 0,
    x = 0,
    z = 0,
    count = 0;
  for (const p of peaks) {
    const near = peaks.filter(t => (t.dx - p.dx) ** 2 + (t.dz - p.dz) ** 2 < 5.1);
    const sum = near.reduce((s, t) => s + t.score * t.score, 0);
    if (sum > best) {
      best = sum;
      x = avg(near.map(t => t.dx)) * 0.04;
      z = avg(near.map(t => t.dz)) * 0.04;
      count = near.length;
    }
  }
  return { x, z, count, best, n: peaks.length };
}
