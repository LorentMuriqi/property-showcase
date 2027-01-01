import { type Patches } from "./inference";
import { type Station } from "./survey";
import { area, clamp, covers, type Camera, TAU, wallDistance, type Space, type XY } from "./geometry";
import { bounds } from "./atlas";

const median = (a: number[], t = 0.5) => a.sort((x, y) => x - y)[Math.floor(t * (a.length - 1))];
export const eye = 1.3,
  ceiling = 2.75;
export const W = 384,
  H = W / 2;
export type Shot = { c: Camera; depth: Float32Array; samples?: Station["samples"] };

// Calibrate each perspective prediction separately. Use a robust lower
// disparity envelope for the floor and triangulated features for range.
function depthMap(p: Patches, tie: Station["samples"]): Float32Array {
  const sz = Math.sqrt(p.data.length / 4);
  const st = Math.sin(-0.135),
    ct = Math.cos(-0.135),
    fov = 1.345;
  const maps = new Float32Array(W * H),
    ws = new Float32Array(W * H);
  for (let side = 0; side < 4; side++) {
    const at = (x: number, y: number) => p.data[(side * sz + y) * sz + x] * p.scales[side];
    const q: number[] = [],
      s: number[] = [];
    for (let j = 0; j < sz; j++) {
      const slope = -(st + ct * (1 - ((j + 0.5) * 2) / sz) * fov) / eye;
      if (slope < 0.49 || slope > 1.065) continue;
      const row = [];
      for (let i = 2; i < sz - 2; i += 2) row.push(at(i, j));
      q.push(median(row, 0.14));
      s.push(slope);
    }
    const mean = (a: number[]) => a.reduce((b, c) => b + c, 0) / a.length;
    const a = mean(q),
      b = mean(s);
    const slope = mean(q.map((t, j) => (t - a) * (s[j] - b))) / mean(s.map(t => (t - b) ** 2));
    let bias = Number.isFinite(slope) && slope > 0 ? clamp(b - a / slope, 0.062, 0.185) : 0.12;
    const corrections: number[] = [];
    for (const land of tie ?? []) {
      const th = land.u - (side * TAU) / 4,
        dz = Math.cos(th) * Math.cos(land.v),
        dy = Math.sin(land.v);
      const dot = ct * dz + st * dy;
      if (dot < 0.58 || land.d * dot < 2.14 || land.d > 8.5) continue;
      const u = 0.5 + (0.5 * Math.sin(th) * Math.cos(land.v)) / (dot * fov),
        v = 0.5 - (0.5 * (ct * dy - st * dz)) / (dot * fov);
      if (Math.min(u, 1 - u, v, 1 - v) < 0.025) continue;
      const rel = at(Math.floor(u * sz), Math.floor(v * sz)) / a;
      if (rel > 0.68) continue;
      const estimate = (1 / (land.d * dot) - b * rel) / (1 - rel);
      if (estimate > -0.18 && estimate < 0.36) corrections.push(estimate);
    }
    if (corrections.length >= 2) {
      const expect = clamp(median(corrections), 0.032, 0.2);
      const confidence = Math.min(0.82, corrections.length * 0.113);
      bias += (expect - bias) * confidence;
    }
    const gain = (b - bias) / a;
    if (!(gain > 0 && Number.isFinite(gain))) continue;
    for (let y = 0; y < H; y++) {
      const angle = (0.5 - (y + 0.5) / H) * Math.PI,
        dy = Math.sin(angle),
        h = Math.cos(angle);
      for (let x = 0; x < W; x++) {
        const th = ((x + 0.5) / W - 0.5 - side / 4) * TAU;
        const dz = Math.cos(th) * h,
          dx = Math.sin(th) * h;
        const dot = ct * dz + st * dy;
        if (dot <= 0.22) continue;
        const u = 0.5 + (0.5 * dx) / (dot * fov),
          v = 0.5 - (0.5 * (ct * dy - st * dz)) / (dot * fov);
        const margin = Math.min(u, v, 1 - u, 1 - v);
        if (margin < 0.016) continue;
        const i = Math.floor(u * sz - 0.5),
          j = Math.floor(v * sz - 0.5),
          fx = u * sz - 0.5 - i,
          fy = v * sz - 0.5 - j;
        const raw =
          (1 - fy) * ((1 - fx) * at(i, j) + fx * at(i + 1, j)) +
          fy * ((1 - fx) * at(i, j + 1) + fx * at(i + 1, j + 1));
        const d = dot * (gain * raw + bias),
          weight = Math.min(1, margin * 5) ** 2;
        const ix = y * W + x;
        maps[ix] += d * weight;
        ws[ix] += weight;
      }
    }
  }
  for (let i = 0; i < maps.length; i++) maps[i] = maps[i] > 0.001 ? ws[i] / maps[i] : 0;
  return maps;
}

export function shot(st: Station, field: Patches): Shot {
  return {
    c: { x: st.x, z: st.z, offset: st.offset, y: eye },
    depth: depthMap(field, st.samples),
    samples: st.samples,
  };
}

// Subsample vertical bands above most furniture. Use the median range of
// each bearing, so a lamp or a ceiling edge cannot move a complete wall.
type Ray = { x: number; z: number; dx: number; dz: number; r: number };
function sweep(c: Camera, depth: Float32Array): Ray[] {
  const rays: Ray[] = [];
  for (let i = 0; i < W; i += 2) {
    const ranges = [];
    for (let j = H / 2 - 42; j < H / 2 + 3; j += 2) {
      const el = (0.5 - (j + 0.5) / H) * Math.PI,
        d = depth[j * W + i],
        y = eye + Math.sin(el) * d;
      if (d > 0.22 && d < 10 && y < 2.16) ranges.push(d * Math.cos(el));
    }
    if (ranges.length < 3) continue;
    const r = median(ranges),
      a = ((i + 0.5) / W - 0.5) * TAU + c.offset;
    rays.push({ x: c.x, z: c.z, dx: Math.sin(a), dz: -Math.cos(a), r });
  }
  return rays;
}

// An orthogonal envelope with an optional re-entrant corner, estimated by
// ray casting. A cut must reduce the error along both return walls.
export function trace(shots: Shot[]): XY[] | undefined {
  const rays = shots.flatMap(t => sweep(t.c, t.depth));
  if (rays.length < shots.length * W * 0.32) return;
  function extent(axis: "x" | "z", side: number) {
    const shift = axis === "x" ? "dx" : "dz";
    const bound = Math.max(...shots.map(t => side * t.c[axis])) + 0.32;
    const values = rays
      .filter(q => q[shift] * side > 0.6)
      .map(q => side * (q[axis] + q.r * q[shift]))
      .filter(x => x >= bound - 0.09 && x <= bound + 5.8);
    if (values.length < 24) return NaN;
    const limit = median(values, 0.86),
      spread = 0.24;
    let pick = -1e6,
      pos = 0;
    for (let at = bound; at <= limit + 0.13; at += 0.045) {
      const inliers = values.filter(v => Math.abs(at - v) < spread);
      const score = inliers.length + (at - limit) * Math.min(44, values.length * 0.17);
      if (inliers.length && score > pick) {
        pos = median(inliers);
        pick = score;
      }
    }
    return pick === -1e6 ? NaN : side * (Math.max(bound, pos) + 0.05);
  }
  const x0 = extent("x", -1),
    x1 = extent("x", 1),
    z0 = extent("z", -1),
    z1 = extent("z", 1);
  const w = x1 - x0,
    d = z1 - z0;
  if (![w, d].every(t => t > 3.4 && t < 18)) return;
  const base: XY[] = [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ];
  const loss = (hit: number, r: number) => {
    const residual = (hit - r) / (0.15 + 0.1 * r);
    return Math.min(5.5, Math.abs(residual)) * (residual < 0 ? 1.36 : 1);
  };
  // Corners must also preserve sightlines to triangulated landmarks.
  // This suppresses aggressive cropping by a lower resolution depth pass.
  const landmarks = shots.flatMap(({ samples, c }) =>
    (samples ?? [])
      .filter(s => s.d < 8)
      .map(s => ({
        x: c.x + s.d * Math.cos(s.v) * Math.sin(s.u + c.offset),
        z: c.z - s.d * Math.cos(s.v) * Math.cos(s.u + c.offset),
      })),
  );
  const errors = rays.map(q =>
    loss(Math.min(((q.dx > 0 ? x1 : x0) - q.x) / q.dx, ((q.dz > 0 ? z1 : z0) - q.z) / q.dz), q.r),
  );
  let best = rays.length * 0.055,
    poly = base;
  for (let k = 0; k < 4; k++) {
    const [x, z] = base[k],
      sx = x === x0 ? -1 : 1,
      sz = z === z0 ? -1 : 1;
    const points = rays
      .map((q, i) => ({
        x: (x - q.x) * sx,
        z: (z - q.z) * sz,
        u: q.dx * sx,
        v: q.dz * sz,
        r: q.r,
        loss: errors[i],
      }))
      .filter(t => t.u > 0 || t.v > 0);
    const step = Math.max(0.17, Math.max(w, d) / 48);
    for (let a = 0.84; a < w - 1.8; a += step)
      for (let b = 0.84; b < d - 1.8; b += step) {
        const px = x - sx * a,
          pz = z - sz * b;
        if (shots.some(({ c }) => sx * (c.x - px) > -0.3 && sz * (c.z - pz) > -0.3)) continue;
        let gain = 0,
          nx = 0,
          nz = 0;
        for (const q of points) {
          const tx = (q.x - a) / q.u,
            tz = (q.z - b) / q.v;
          const nearX = q.u > 0 ? tx : -Infinity,
            nearZ = q.v > 0 ? tz : -Infinity;
          const r = Math.max(nearX, nearZ);
          if (!(r > 0 && r < (q.u > 0 ? q.x / q.u : tx) && r < (q.v > 0 ? q.z / q.v : tz))) continue;
          const diff = q.loss - loss(r, q.r);
          gain += diff;
          if (diff > 1 && Math.abs(q.r - r) < 0.25 + 0.105 * r) nearX > nearZ ? nx++ : nz++;
        }
        if (nx < 9 || nz < 9 || gain <= best) continue;
        for (const t of landmarks) {
          const miss = Math.min(sx * (t.x - px), sz * (t.z - pz));
          if (miss > 0.08) gain -= Math.min(16, (miss - 0.08) * 21);
        }
        if (gain <= best) continue;
        best = gain;
        const turn: XY[] = [
          [px, z],
          [px, pz],
          [x, pz],
        ];
        if (k % 2 === 0) turn.reverse();
        poly = [...base.slice(0, k), ...turn, ...base.slice(k + 1)];
      }
  }
  if (area(poly) < 18 || shots.some(t => !covers(poly, t.c.x, t.c.z))) return;
  let agree = 0;
  for (const q of rays) {
    const r = wallDistance(poly, { x: q.x, z: q.z, offset: 0, y: eye }, Math.atan2(q.dx, -q.dz));
    if (Math.abs(q.r - r) < 0.23 + r * 0.21) agree++;
  }
  return agree > rays.length * 0.56 ? returns(poly, rays, shots) : undefined;
}

// Fuse near-surface evidence along each vertical column. A closer view
// through empty space vetoes an apparent surface seen by a distant camera.
// This is a single-valued height field. It cannot resolve undercuts.
export function lift(room: Space, shots: Shot[]) {
  const { left, top, right, bottom } = bounds(room),
    spanX = right - left,
    spanZ = bottom - top;
  const step = Math.max(0.039, spanX / 264, spanZ / 264);
  const w = Math.min(265, Math.ceil(spanX / step) + 1),
    h = Math.min(265, Math.ceil(spanZ / step) + 1);
  const grid = new Float32Array(w * h),
    dx = spanX / (w - 1),
    dz = spanZ / (h - 1);
  const group = shots.map(t => ({
    ...t,
    upper: Float32Array.from({ length: W }, (_, i) =>
      median([3, 6, 9, 12, 15].map(k => t.depth[(H / 2 - k) * W + i] * Math.cos((Math.PI * (k - 0.5)) / H))),
    ),
    wall: Float32Array.from({ length: W }, (_, i) =>
      wallDistance(room.walls, t.c, ((i + 0.5) / W - 0.5) * TAU + t.c.offset),
    ),
  }));
  const projections = group.map(t => ({ t, r: 0, u: 0, weight: 0 }));
  const inside = new Uint8Array(w * h);
  for (let j = 1; j < h - 1; j++)
    for (let i = 1; i < w - 1; i++) {
      const k = i + j * w,
        x = left + dx * i,
        z = top + dz * j;
      if (!covers(room.walls, x, z)) continue;
      let nearest = 99;
      for (const o of projections) {
        const { c, wall } = o.t;
        const r = Math.hypot(x - c.x, z - c.z);
        nearest = Math.min(nearest, r);
        const u = Math.floor((1.5 + (Math.atan2(x - c.x, c.z - z) - c.offset) / TAU) * W) % W;
        o.r = r;
        o.u = u;
        o.weight = r + 0.095 < wall[u] && r < 5.6 ? 1 / (1 + 0.44 * r * r) : 0;
      }
      if (nearest < 0.3) continue;
      inside[k] = 1;
      for (let y = 1.125; y > 0.155; y -= 0.045) {
        let n = 0,
          support = 0,
          clear = 0;
        for (const o of projections) {
          if (!o.weight) continue;
          const r = o.r,
            v = Math.floor((0.5 - Math.atan2(y - eye, r) / Math.PI) * H);
          const d = o.t.depth[v * W + o.u];
          if (!d) continue;
          const delta = Math.hypot(r, y - eye) - d;
          const eps = 0.045 + 0.062 * r;
          if (delta < -eps) {
            clear += Math.min(1, (-delta - eps) / eps) * o.weight;
            continue;
          }
          const near = Math.abs(delta) / eps;
          if (near > 1.25 || (d * r) / Math.hypot(r, y - eye) > o.t.wall[o.u] - 0.22) continue;
          const over = o.t.depth[Math.max(0, v - 6) * W + o.u];
          const separation = o.t.upper[o.u] - r;
          if (separation < 0.13 + 0.055 * r && o.t.wall[o.u] - r < 1.19) continue;
          if (separation < 0.26 && over < d + 0.21 && y > 0.88) continue;
          if (separation < 0.35 && y > 1.04) continue;
          const change = over > d + 0.17 ? 1 : 0.65;
          support += o.weight * (1 - 0.52 * near) * change;
          n++;
        }
        if (support > (n > 1 ? 0.095 : 0.118) + 1.13 * clear) {
          grid[k] = y;
          break;
        }
      }
    }
  // Close only small interior gaps, then regularise the noisy silhouettes.
  const n = Math.max(1, Math.round(0.098 / step));
  const samples: number[] = [];
  for (let pass = 0; pass < 4; pass++) {
    const src = grid.slice();
    for (let j = n; j < h - n; j++)
      for (let i = n; i < w - n; i++) {
        const k = i + j * w;
        if (!inside[k]) continue;
        samples.length = 0;
        let sum = 0,
          mass = 0;
        for (let v = -n; v <= n; v++)
          for (let u = -n; u <= n; u++) {
            const value = src[k + u + v * w];
            if (pass < 2) samples.push(value);
            else {
              const weight = 1 / (1 + 0.5 * (u * u + v * v) + (pass === 2 ? 17 : 3) * (value - src[k]) ** 2);
              sum += value * weight;
              mass += weight;
            }
          }
        grid[k] = pass < 2 ? median(samples, pass ? 0.5 : 0.59) : sum / mass;
      }
  }
  const seen = new Uint8Array(grid.length),
    pool = new Int32Array(grid.length);
  for (let k = 0; k < grid.length; k++) {
    if (seen[k] || grid[k] < 0.135) continue;
    let size = 1,
      max = 0;
    pool[0] = k;
    seen[k] = 1;
    for (let t = 0; t < size; t++) {
      const i = pool[t];
      max = Math.max(max, grid[i]);
      for (const q of [i - 1, i + 1, i - w, i + w])
        if (!seen[q] && grid[q] >= 0.135) {
          pool[size++] = q;
          seen[q] = 1;
        }
    }
    // A long, thin strip flush with a boundary is better supported by
    // the wall texture than by an isolated vertical ridge.
    let wallStrip = false;
    if (max > 0.84) {
      let x0 = w,
        z0 = h,
        x1 = 0,
        z1 = 0;
      for (let t = 0; t < size; t++) {
        const x = pool[t] % w,
          z = Math.floor(pool[t] / w);
        x0 = Math.min(x0, x);
        z0 = Math.min(z0, z);
        x1 = Math.max(x1, x);
        z1 = Math.max(z1, z);
      }
      wallStrip =
        ((x1 - x0) * dx < 1.19 && Math.min(x0, w - 1 - x1) * dx < 0.24 && (z1 - z0) * dz > 2.45) ||
        ((z1 - z0) * dz < 1.19 && Math.min(z0, h - 1 - z1) * dz < 0.24 && (x1 - x0) * dx > 2.45);
    }
    if (size * dx * dz < 0.159 || max < 0.285 || wallStrip) for (let t = 0; t < size; t++) grid[pool[t]] = 0;
  }
  // Estimate a locally level top. Repeatedly snap noisy estimates to
  // neighbouring samples on the same side of a height discontinuity.
  for (let pass = 0; pass < 2; pass++) {
    const src = grid.slice();
    for (let j = 1; j < h - 1; j++)
      for (let i = 1; i < w - 1; i++) {
        const k = i + j * w,
          ref = src[k];
        if (ref < 0.135) continue;
        const radius = 2 * n;
        let sum = 0,
          mass = 0;
        for (let v = Math.max(-j, -radius); v <= Math.min(radius, h - j - 1); v++)
          for (let u = Math.max(-i, -radius); u <= Math.min(radius, w - i - 1); u++) {
            const value = src[k + u + v * w];
            if (value < 0.135 || Math.abs(value - ref) > 0.245) continue;
            const weight = 1 / (1 + (value - ref) ** 2 * 26);
            sum += weight * value;
            mass += weight;
          }
        grid[k] = sum / mass;
      }
  }
  // Wide, contiguous shelves often inherit false folds from reflections.
  // Flatten their interior only when most measurements support a common
  // height. Keep irregular rims and gaps outside the observed footprint.
  seen.fill(0);
  for (let k = 0; k < grid.length; k++) {
    if (seen[k] || grid[k] < 0.64) continue;
    let size = 1;
    pool[0] = k;
    seen[k] = 1;
    for (let t = 0; t < size; t++) {
      const i = pool[t];
      for (const q of [i - 1, i + 1, i - w, i + w])
        if (!seen[q] && grid[q] >= 0.64) {
          pool[size++] = q;
          seen[q] = 1;
        }
    }
    const area = size * dx * dz;
    if (area < 0.68 || area > 6.5) continue;
    const cols = Array.from(pool.subarray(0, size)),
      heights = cols.map(i => grid[i]),
      xs = cols.map(i => i % w),
      zs = cols.map(i => Math.floor(i / w));
    const lo = median(heights, 0.18),
      hi = median(heights, 0.82);
    if (hi - lo > 0.24) continue;
    const x0 = median(xs, 0.04),
      x1 = median(xs, 0.96),
      z0 = median(zs, 0.04),
      z1 = median(zs, 0.96);
    if ((x1 - x0) * dx < 0.52 || (z1 - z0) * dz < 0.52 || size < 0.65 * (x1 - x0) * (z1 - z0)) continue;
    const y = median(heights, 0.36);
    for (const i of cols) grid[i] = 0.83 * y + 0.17 * grid[i];
    for (let v = z0; v <= z1; v++)
      for (let u = x0; u <= x1; u++) {
        const i = v * w + u;
        if (inside[i] && grid[i] > 0.47) grid[i] = 0.92 * y + 0.08 * grid[i];
      }
  }
  let data = "";
  for (let i = 0; i < grid.length; i++)
    data += String.fromCharCode(grid[i] < 0.135 ? 0 : Math.round(grid[i] * 100));
  return { w, h, data: btoa(data) };
}
// A return wall can project into the room beyond a concave corner.
// Test both orientations. Count only rays for which the new wall is
// nearer than the existing shell. Never fit a partition from a lone view.
function returns(poly: XY[], rays: Ray[], shots: Shot[]) {
  if (poly.length !== 6) return poly;
  const pivot = poly.findIndex(([x, z], i) => {
    const a = poly[(i + 5) % 6],
      b = poly[(i + 1) % 6];
    return (x - a[0]) * (b[1] - z) - (z - a[1]) * (b[0] - x) < 0;
  });
  if (pivot < 0) return poly;
  const [x, z] = poly[pivot];
  const subset = rays.map(q => {
    const old = wallDistance(poly, { x: q.x, z: q.z, y: eye, offset: 0 }, Math.atan2(q.dx, -q.dz));
    return { ...q, old };
  });
  let best = rays.length * 0.051,
    result = poly;
  for (const direction of [1, -1]) {
    const a = poly[(pivot - direction + 6) % 6],
      b = poly[(pivot + direction + 6) % 6];
    const sx = Math.sign(x - b[0]),
      sz = Math.sign(z - b[1]),
      tx = Math.sign(x - a[0]),
      tz = Math.sign(z - a[1]);
    const at = (s: number, t: number): XY => [x + s * sx + t * tx, z + s * sz + t * tz];
    const local = (p: { x: number; z: number }) => ({
      s: (p.x - x) * sx + (p.z - z) * sz,
      t: (p.x - x) * tx + (p.z - z) * tz,
    });
    const eyes = shots.map(a => local(a.c));
    const projected = subset
      .map(q => {
        const p = local(q);
        const ds = sx * q.dx + sz * q.dz,
          dt = tx * q.dx + tz * q.dz;
        return { ...p, ds, dt, r: q.r, old: q.old, wt: 1 / (0.12 + 0.1 * q.r) };
      })
      .filter(q => q.r < 6 && q.old > 0.4);
    const score = (e: number) => Math.min(3.5, Math.abs(e)) * (e < 0 ? 1.44 : 1);
    for (let start = 0.205; start < 2.46; start += 0.105)
      for (let stop = start + 0.27; stop < Math.min(start + 0.97, 2.88); stop += 0.15)
        for (let w = 0.68; w < 2.55; w += 0.115) {
          const lip = 0.17;
          if (eyes.some(c => c.s < w + 0.28 && c.s > -lip - 0.28 && c.t < stop + 0.28 && c.t > start - 0.28))
            continue;
          let gain = 0,
            back = 0,
            front = 0,
            end = 0;
          const views = new Set<number>();
          for (const q of projected) {
            const s = (q.ds > 0 ? -lip - q.s : w - q.s) / q.ds,
              t = (q.dt > 0 ? start - q.t : stop - q.t) / q.dt;
            const hit = Math.max(s, t);
            if (!(hit > 0 && hit < q.old)) continue;
            const u = q.s + hit * q.ds,
              v = q.t + hit * q.dt;
            if (u < -lip - 0.0001 || u > w + 0.0001 || v < start - 0.0001 || v > stop + 0.0001) continue;
            const net = score((q.old - q.r) * q.wt) - score((hit - q.r) * q.wt);
            gain += net;
            if (net < 0.6 || Math.abs(hit - q.r) * q.wt > 1.1) continue;
            if (s > t) {
              if (q.ds < 0) end++;
            } else if (q.dt > 0) back++;
            else front++;
            views.add(q.s * 100 + q.t);
          }
          if (gain <= best || views.size < 3 || Math.min(back, front) < 6 || end < 7) continue;
          const outline = [at(0, start), at(w, start), at(w, stop), at(-lip, stop), at(-lip, 0)];
          if (direction < 0) outline.reverse();
          const shape = [...poly.slice(0, pivot), ...outline, ...poly.slice(pivot + 1)];
          if (
            outline.slice(1, 4).some(q => !covers(poly, ...q)) ||
            shots.some(q => !covers(shape, q.c.x, q.c.z))
          )
            continue;
          if (
            shots.some(q =>
              shots.some(b => {
                const dx = b.c.x - q.c.x,
                  dz = b.c.z - q.c.z,
                  span = Math.hypot(dx, dz);
                return (
                  span < 3.3 &&
                  wallDistance(shape, q.c, Math.atan2(dx, -dz)) < span - 0.14 &&
                  wallDistance(poly, q.c, Math.atan2(dx, -dz)) > span
                );
              }),
            )
          )
            continue;
          best = gain;
          result = shape;
        }
  }
  return result;
}
