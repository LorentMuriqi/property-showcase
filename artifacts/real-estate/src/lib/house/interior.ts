import { TAU, clamp, wallDistance, type Depth, type Space } from "./geometry";

// Estimate a connected, floor-supported surface from the automatic radial samples.
// The layout and camera pose already belong to the saved tour. Do not refit either.
export function interior(
  room: Space,
  samples: Depth,
  shell: Depth,
  photo: HTMLCanvasElement,
  compact: boolean,
) {
  if (samples.width !== 256 || samples.height !== 128 || shell.width !== 256 || shell.height !== 128)
    throw Error("Unexpected automatic depth size");
  const { width: w, height: h } = samples,
    c = room.camera,
    eye = c.y,
    step = TAU / w;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(photo, 0, 0, w, h);
  const rgb = ctx.getImageData(0, 0, w, h).data;
  canvas.width = canvas.height = 1;
  const wrap = (x: number) => (x + w) % w;
  const pos = (x: number, y: number) => y * w + wrap(x);
  const pitch = (y: number) => step * (y + 0.5 - h * 0.5);
  const row = (r: number, t: number) => h * 0.5 - 0.5 + Math.atan2(eye - t, r) / step;
  const radius = (y: number, t: number) => (eye - t) / Math.tan(pitch(y));
  const angle = (x: number) => (x + 0.5 - w * 0.5) * step + c.offset;
  const walls = Float32Array.from({ length: w }, (_, x) => wallDistance(room.walls, c, angle(x)));
  const low = new Float32Array(w),
    high = new Float32Array(w),
    height = new Float32Array(w);
  const rise = new Float32Array(w * h);
  const values: number[] = [];
  // Low-resolution stereo can interleave visible furniture with samples of the back wall.
  // Work in metres above the floor and require horizontal AND vertical support.
  for (let y = h / 2 + 1; y < h - 4; y++) {
    const s = Math.sin(pitch(y));
    for (let x = 0; x < w; x++) {
      const i = y * w + x,
        d = samples.meters[i],
        t = eye - s * d;
      if (d > 0.18 && t > 0.09 && d < shell.meters[i] - 0.105 && t < eye * 0.95) rise[i] = t;
    }
  }
  for (let x = 0; x < w; x++) {
    let start = 0,
      last = 0;
    values.length = 0;
    for (let y = h / 2 + 1; y < h - 4; y++) {
      const i = y * w + x,
        t = rise[i];
      if (!t || (!rise[i - w] && !rise[i + w]) || (!rise[pos(x - 1, y)] && !rise[pos(x + 1, y)])) continue;
      if (!start) start = y;
      last = y;
      values.push(t);
    }
    if (values.length < 5 || last - start < 4 || !Number.isFinite(walls[x]) || walls[x] < 0.45) continue;
    values.sort((a, b) => a - b);
    low[x] = last;
    high[x] = start;
    height[x] = clamp(values[Math.floor(values.length * 0.55)], 0.16, 0.8 * eye);
  }
  function robust(v: Float32Array, range: number, need: number) {
    const result = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      values.length = 0;
      for (let k = -range; k <= range; k++) if (v[wrap(x + k)]) values.push(v[wrap(x + k)]);
      if (values.length >= need) {
        values.sort((a, b) => a - b);
        result[x] = values[Math.floor(0.5 * values.length)];
      }
    }
    return result;
  }
  const bottom = robust(low, 4, 5),
    top = robust(high, 4, 5);
  const surface = robust(height, 9, 7);
  const edge = new Float32Array(w);
  // Refine the floor contact with real image edges near the depth silhouette.
  // A matching edge in adjacent columns is more useful than an isolated pixel.
  for (let x = 0; x < w; x++) {
    if (!bottom[x] || !surface[x]) continue;
    const y0 = Math.min(h - 10, bottom[x] + 3);
    let best = 7;
    edge[x] = y0;
    const limit = Math.min(h - 10, y0 + 20);
    const ref = 4 * pos(x, limit + 2);
    for (let y = Math.max(top[x] + 5, y0 - 6); y <= limit; y++) {
      let diff = 0,
        similar = 0,
        tail = 0;
      for (let k = -1; k <= 1; k++) {
        const a = 4 * pos(x + k, y - 1),
          b = 4 * pos(x + k, y + 1),
          t = 4 * pos(x + k, y + 3);
        for (let ch = 0; ch < 3; ch++) {
          diff += Math.abs(rgb[a + ch] - rgb[b + ch]);
          similar += Math.abs(rgb[ref + ch] - rgb[b + ch]);
          tail += Math.abs(rgb[t + ch] - rgb[b + ch]);
        }
      }
      // A distant transition on a rug or parquet is weak evidence of a
      // shifted silhouette. Require a clear edge to override metric depth.
      const shift = y - bottom[x];
      const cleanContact = shift <= 15 && similar < 9 * 6 && tail < 9 * 4 && diff > 9 * 20;
      if (!cleanContact && ((shift > 7 && diff < 9 * 24) || (shift > 11 && diff < 9 * 69))) continue;
      const score = diff / 9 / (1 + 0.001 * (y - y0) ** 2 + 0.009 * similar + 0.008 * tail);
      // A high-contrast stripe above the base is often a textile or shelf edge.
      // Prefer a lower contact followed by a coherent patch of visible floor.
      if (y > edge[x] + 2 && similar < 105 && tail < 95 && diff > 130 && score > 0.41 * best) {
        best = score;
        edge[x] = y;
      }
      if (score > best) {
        best = score;
        edge[x] = y;
      }
    }
  }
  // Depth support often disappears near an occluding edge. Follow a
  // confirmed floor contact for at most a few neighbouring bearings.
  const seed = edge.slice();
  for (let x = 0; x < w; x++)
    if (seed[x]) {
      for (const dir of [-1, 1]) {
        if (seed[wrap(x + dir)]) continue;
        let prev = seed[x],
          miss = 0;
        for (let q = 1; q <= 13; q++) {
          const i = wrap(x + q * dir);
          if (seed[i] || edge[i]) break;
          const ref = 4 * pos(i, h - 8);
          let best = 18,
            next = 0;
          for (let y = Math.max(h * 0.5 + 4, prev - 9); y <= Math.min(h - 10, prev + 4); y++) {
            const a = 4 * pos(i, y - 1),
              b = 4 * pos(i, y + 1);
            let d = 0,
              err = 0;
            for (let k = 0; k < 3; k++) {
              d += Math.abs(rgb[a + k] - rgb[b + k]);
              err += Math.abs(rgb[b + k] - rgb[ref + k]);
            }
            const score = d / 3 / (1 + 0.018 * err + 0.055 * (prev - y) ** 2);
            if (score > best) {
              best = score;
              next = y;
            }
          }
          if (!next || next < top[x] + 6 || next > seed[x] + 4) {
            if (++miss > 2) break;
            continue;
          }
          if (miss) {
            for (let u = 1; u <= miss; u++) {
              const b = wrap(i - u * dir);
              edge[b] = prev + (next - prev) * (1 - u / (miss + 1));
              top[b] = top[x];
              surface[b] = surface[x];
            }
            miss = 0;
          }
          edge[i] = prev = next;
          top[i] = top[x];
          surface[i] = surface[x];
        }
      }
    }
  // A floor or rug with weak depth estimates can otherwise turn into a
  // raised island. Compare several samples across the proposed top with
  // the nearby floor. Never identify a piece of furniture by colour alone.
  const floor = new Float32Array(3);
  for (let x = 0; x < w; x++)
    if (edge[x]) {
      const y0 = Math.min(h - 9, Math.max(Math.round(edge[x]) + 4, Math.round(h * 0.85)));
      floor.fill(0);
      for (let k = -3; k <= 3; k++)
        for (let j = 0; j < 3; j++) {
          const id = 4 * pos(x + k, y0 + j);
          for (let ch = 0; ch < 3; ch++) floor[ch] += rgb[id + ch] / 21;
        }
      let contrast = 0,
        strong = 0;
      for (let y = top[x] + 1; y < edge[x]; y++) {
        const id = 4 * pos(x, y);
        let delta = 0;
        for (let ch = 0; ch < 3; ch++) delta += Math.abs(rgb[id + ch] - floor[ch]);
        if (delta > 53) contrast++;
        if (delta > 105) strong++;
      }
      if (contrast < 0.23 * (edge[x] - top[x]) && strong < 2) edge[x] = 0;
    }
  const base = robust(edge, 3, 4);
  const front = new Float32Array(w),
    back = new Float32Array(w),
    plateau = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    if (!base[x] || !top[x] || !surface[x]) continue;
    let sum = 0,
      weight = 0,
      t = 0;
    for (let k = -4; k <= 4; k++) {
      const j = wrap(x + k);
      if (!base[j] || !surface[j]) continue;
      const g = (5 - Math.abs(k)) / (1 + 0.055 * (base[j] - base[x]) ** 2);
      weight += g;
      sum += g * base[j];
      t += g * surface[j];
    }
    const near = radius(sum / weight, 0);
    const yFit = eye - walls[x] * Math.tan(pitch(top[x]));
    const y = clamp((0.88 * t) / weight + 0.12 * clamp(yFit, 0.22, eye * 0.7), 0.18, eye * 0.7);
    const far = Math.min(
      walls[x] - 0.025,
      near + 2.6,
      Math.max(near + 0.39, radius(Math.max(top[x], h / 2 + 1), y)),
    );
    if (near < 0.22 || far < near + 0.17) continue;
    front[x] = near;
    back[x] = far;
    plateau[x] = y;
  }
  // Median regularisation does not cross the gap between objects.
  const radiusFront = robust(front, 4, 5),
    radiusBack = robust(back, 4, 5),
    lift = robust(plateau, 7, 6);
  for (let x = 0; x < w; x++)
    if (front[x]) {
      let lo = 0,
        hi = 0,
        t = 0,
        n = 0;
      for (let k = -5; k <= 5; k++) {
        const j = wrap(x + k);
        if (!radiusFront[j] || !radiusBack[j] || !lift[j] || Math.abs(radiusFront[x] - radiusFront[j]) > 0.7)
          continue;
        const q = 6 - Math.abs(k);
        lo += q * radiusFront[j];
        hi += q * radiusBack[j];
        t += q * lift[j];
        n += q;
      }
      if (!n) {
        front[x] = 0;
        continue;
      }
      const r = Math.min(walls[x] - 0.025, (0.55 * hi) / n + 0.45 * back[x]);
      const f = (0.6 * lo) / n + 0.4 * front[x];
      if (f + 0.14 > r) {
        front[x] = 0;
        continue;
      }
      front[x] = f;
      back[x] = r;
      plateau[x] = t / n;
    }
  // Remove unsupported narrow spikes. End all surviving strips on the floor.
  // Do not bridge a doorway or a concave return in the room boundary.
  const cuts = new Uint8Array(w);
  for (let x = 0; x < w; x++) {
    const n = wrap(x + 1);
    if (
      front[x] &&
      front[n] &&
      (Math.abs(front[x] - front[n]) > 0.32 + 0.12 * Math.min(front[x], front[n]) ||
        Math.abs(back[x] - back[n]) > 0.58 + 0.15 * Math.min(back[x], back[n]) ||
        wallDistance(room.walls, c, angle(x + 0.5)) < (back[x] + back[n]) * 0.5)
    )
      cuts[x] = 1;
  }
  const joins = (a: number, b: number) => front[a] && front[b] && !cuts[wrap(a + 1) === b ? a : b];
  for (let x = 0; x < w; x++) {
    if (!front[x]) continue;
    let n = 1;
    for (const sign of [-1, 1])
      for (let k = 1; k < 12; k++) {
        if (!joins(wrap(x + sign * (k - 1)), wrap(x + sign * k))) break;
        n++;
      }
    if (n < 11) front[x] = 0;
  }
  const depth: Depth = { width: w, height: h, meters: shell.meters.slice() };
  const vertices: number[] = [],
    indices: number[] = [],
    shades: number[] = [];
  const sections = compact ? 6 : 14;
  const col = new Int32Array(w).fill(-1);
  for (let x = 0; x < w; x++) {
    if (!front[x]) continue;
    const a = angle(x),
      dx = Math.sin(a),
      dz = -Math.cos(a);
    const near = front[x],
      far = back[x],
      y = plateau[x];
    const add = (r: number, t: number, shade: number) => {
      vertices.push(c.x + r * dx, t, c.z + r * dz);
      shades.push(shade);
    };
    col[x] = vertices.length / 3;
    add(near, 0, 0.4);
    add(near, 0.9 * y, 0.86);
    for (let k = 0; k <= sections; k++) {
      const f = k / sections,
        r = near + (far - near) * f;
      const index = Math.round(row(r, y));
      let sum = 0,
        weight = 0;
      for (let u = -2; u <= 2; u++)
        for (let v = -1; v <= 1; v++) {
          const val = rise[pos(x + u, index + v)];
          if (val && Math.abs(val - y) < 0.29) {
            sum += val - y;
            weight++;
          }
        }
      const detail = weight > 5 ? sum / weight : 0;
      const raised = y + detail * 0.28;
      const inset = Math.min(0.035, (far - near) * 0.08);
      // Round the rim inwards without raising unsupported spikes.
      add(r + inset * (1 - f), raised, k === 0 ? 0.96 : 1);
    }
    add(far, 0, 0.37);
    // Project the *accepted* envelope to obtain the occlusion mask. Raw
    // outliers must never punch holes in the walls or floor.
    for (let k = Math.floor(row(far, y)); k <= Math.ceil(row(near, 0)); k++) {
      const i = k * w + x;
      const r = clamp(radius(k, y), near, far);
      depth.meters[i] = Math.min(depth.meters[i], r / Math.cos(pitch(k)));
    }
  }
  const end = sections + 3;
  for (let x = 0; x < w; x++) {
    const a = col[x],
      j = wrap(x + 1),
      b = col[j];
    if (a < 0) continue;
    if (joins(x, j))
      for (let k = 0; k < end; k++) indices.push(a + k, b + k, a + k + 1, a + k + 1, b + k, b + k + 1);
    for (const side of [wrap(x - 1), j]) {
      if (joins(x, side)) continue;
      for (let k = 1; k < end; k++) indices.push(a, a + k, a + k + 1);
    }
  }
  return { vertices: new Float32Array(vertices), indices, shades: new Float32Array(shades), depth };
}
