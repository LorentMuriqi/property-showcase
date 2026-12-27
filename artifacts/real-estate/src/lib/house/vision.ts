import { directions, resolveWalls } from "./structure";
import { clamp, TAU, type XY } from "./geometry";

// Bearings are clockwise from plan up. The absolute scale of a single
// equirectangular image is unknown. Use one shared, nominal camera height.
export const EYE = 1.5,
  HEIGHT = 2.75,
  Q = Math.PI / 2;
export const turn = (a: number) => a - TAU * Math.round(a / TAU);
export const rotate = ([x, z]: XY, a: number): XY => [
  x * Math.cos(a) - z * Math.sin(a),
  x * Math.sin(a) + z * Math.cos(a),
];
export type View = {
  id: number;
  floor: string;
  angle: number;
  sense: number;
  sides: number[];
  outline: XY[];
  features: Feature[];
  fine?: Feature[];
  fingerprint: Uint8Array;
  hash: string;
};
type Feature = { x: number; y: number; d: Uint8Array };
export type Link = { a: number; b: number; yaw: number; pitch?: number; target?: number };
export type Frame = { id: number; floor: string; pixels: Uint8ClampedArray; width: number };
type Wall = { score: number; d: number; top: number; bottom: number };
const zero = (): Wall => ({ score: 0, d: 0, top: 0, bottom: 0 });

// An upright wall projects its ceiling and floor edges to two atan curves.
// Score entire arcs in the panorama, not single high-contrast pixels on
// furniture. Both hemispheres vote, with extra weight for paired boundaries.
export function scan(frame: Frame, ranges?: Float32Array): View | null {
  const { width: w, pixels: p } = frame,
    h = w / 2,
    m = h / 2,
    k = w / TAU;
  if (w < 384 || w % 4 || p.length !== w * h * 4) return null;
  const lum = new Uint8Array(w * h),
    edge = new Float32Array(w * h),
    smooth = new Float32Array(w * h);
  let total = 0,
    totalSq = 0;
  let key1 = 5381,
    key2 = 7;
  for (let i = 0; i < lum.length; i++) {
    const y = (lum[i] = (p[4 * i] * 54 + p[4 * i + 1] * 183 + p[4 * i + 2] * 19) >> 8);
    total += y;
    totalSq += y * y;
    key1 = Math.imul(key1, 33) ^ y;
    key2 = Math.imul(key2, 65599) ^ p[4 * i + 2];
  }
  if (totalSq / lum.length - (total / lum.length) ** 2 < 22) return null;
  const hash = key1.toString(36) + "." + key2.toString(36);
  for (let y = 5; y < h - 5; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const diff = (a: number, b: number) =>
        Math.max(
          Math.abs(lum[a] - lum[b]),
          0.57 * Math.max(Math.abs(p[4 * a] - p[4 * b]), Math.abs(p[4 * a + 2] - p[4 * b + 2])),
        );
      const dy = diff(i - 2 * w, i + w),
        wide = diff(i - 4 * w, i + 3 * w);
      const dx = diff(i - 1, i + 1);
      edge[i] = clamp((0.72 * dy + 0.28 * wide - 1.5 - 0.33 * dx) / 21, 0, 1);
    }
  for (let i = 5 * w; i < (h - 5) * w; i++) {
    const v = Math.max(
      edge[i],
      0.82 * edge[i - w],
      0.82 * edge[i + w],
      0.43 * edge[i - 2 * w],
      0.43 * edge[i + 2 * w],
    );
    smooth[i] = 0.58 * v + 0.21 * (edge[i - 1] + edge[i + 1]);
  }
  function sample(x: number, r: number) {
    const a = Math.round(m - k * Math.atan((HEIGHT - EYE) * r)),
      b = Math.round(m + k * Math.atan(EYE * r));
    const top = smooth[a * w + x],
      bottom = smooth[b * w + x];
    return [top, bottom] as const;
  }
  function arc(theta: number, dist: number, range = 0.81, n = 25) {
    let score = 0,
      top = 0,
      bottom = 0,
      visible = 0;
    for (let i = 0; i < n; i++) {
      const a = ((i / (n - 1)) * 2 - 1) * range;
      const x = (Math.floor(w / 2 + (theta + a) * k) + w * 2) % w;
      const [u, v] = sample(x, Math.cos((x + 0.5 - w / 2) / k - theta) / dist);
      score += u * 0.55 + v * 0.27 + Math.min(u, v) * 0.18;
      top += u;
      bottom += v;
      visible += Number(Math.max(u, v) > 0.28);
    }
    return { score: (score / n) * (0.75 + (0.25 * visible) / n), top: top / n, bottom: bottom / n, d: dist };
  }
  function wall(theta: number, prior?: number) {
    let best = zero();
    // Work in inclination space for roughly one image row per step.
    for (let r = 0.088; r < 1.19; r += 0.012) {
      const d = (HEIGHT - EYE) / Math.tan(r);
      if (prior && (d < prior * 0.85 || d > prior * 1.18)) continue;
      const a = arc(theta, d);
      if (a.score > best.score) best = a;
    }
    if (best.d) {
      const d0 = best.d;
      for (let j = -6; j <= 6; j++) {
        const a = arc(theta, d0 * (1 + j * 0.005), 0.81, 41);
        if (a.score > best.score) best = a;
      }
    }
    return best;
  }
  let best = -1,
    angle = 0,
    walls: Wall[] = [];
  function orient(theta: number, prior?: Wall[]) {
    const list = Array.from({ length: 4 }, (_, i) => wall(theta + i * Q, prior?.[i].d));
    const val = list.reduce((s, t) => s + Math.sqrt(t.score), 0);
    if (val > best) {
      angle = theta;
      walls = list;
      best = val;
    }
  }
  const direction = directions(lum, w);
  if (direction.confidence > 0.24) orient(direction.phi);
  else {
    for (let i = 0; i < 30; i++) orient(((i - 15) * Q) / 30);
    const t0 = angle,
      hint = walls;
    for (let i = -6; i <= 6; i++) orient(t0 + (i * Q) / 270, hint);
  }
  const count = 256;
  const aligned = new Float32Array(count),
    plane: number[] = [];
  for (let i = 0; i < count; i++) {
    const bearing = angle + (i * TAU) / count;
    const pixel = (Math.floor(w / 2 + bearing * k) + w * 2) % w;
    if (ranges) aligned[i] = ranges[Math.floor(((pixel + 0.5) * ranges.length) / w)];
    let max = 0,
      dist = 0;
    for (let j = 14; j <= 178; j++) {
      const d = 1.25 / Math.tan(j / 160);
      const [u, v] = sample(pixel, 1 / d);
      const score = u + 0.32 * v + 0.6 * Math.min(u, v);
      if (score > max && score > 0.4) {
        dist = d;
        max = score;
      }
    }
    plane.push(dist);
  }
  const sides =
    direction.confidence > 0.24
      ? resolveWalls(
          direction,
          plane,
          walls.map(t => t.d),
          (i, d) => arc(angle + i * Q, d, 0.73, 37).score,
          aligned,
        )
      : walls.map(t => t.d);
  walls = sides.map((d, i) => arc(angle + i * Q, d, 0.7, 41));
  const sense = walls.reduce((s, t) => s + t.score, 0) / 4;
  if (
    walls.filter(t => t.score > 0.12).length < 3 ||
    sides.some(d => d < 0.38 || d > 14.5) ||
    sense < 0.15 ||
    walls.every(t => t.top < 0.13)
  )
    return null;

  // Determine whether a perpendicular return is supported by *both* arcs
  // near a corner. Only cut away a corner when all adjoining wall sections
  // agree, to avoid turning the silhouette of a sofa into a recess.
  function recess(i: number): XY | null {
    const right = sides[(i + 1) % 4],
      front = sides[i],
      rot = angle + i * Q;
    const samples: [number, number, number, number][] = [];
    for (let j = 0; j < 36; j++) {
      const a = ((j + 0.5) * Q) / 36;
      const x = (Math.floor(w / 2 + (rot + a) * k) + 2 * w) % w;
      const near = Math.min(right / Math.sin(a), front / Math.cos(a));
      const [u, v] = sample(x, 1 / near);
      samples.push([x, Math.sin(a), Math.cos(a), Math.min(u, v)]);
    }
    let found: XY | null = null,
      bestGain = 0;
    for (let a = 0.22; a < 0.86; a += 0.04)
      for (let b = 0.22; b < 0.86; b += 0.04) {
        let gain = 0,
          s1 = 0,
          s2 = 0,
          l = 0;
        for (const [x, s, c, old] of samples) {
          const d1 = (a * right) / s,
            d2 = (b * front) / c,
            r = Math.max(d1, d2);
          if (r + 0.12 >= Math.min(right / s, front / c)) continue;
          const [u, v] = sample(x, 1 / r),
            both = Math.min(u, v);
          gain += both - old - 0.18;
          l++;
          if (both > 0.44) {
            if (d1 > d2) s1++;
            else s2++;
          }
        }
        if (l > 7 && s1 > 2 && s2 > 2 && gain > Math.max(3.8, bestGain)) {
          found = [a * right, b * front];
          bestGain = gain;
        }
      }
    return found;
  }
  const outline: XY[] = [];
  for (let i = 0; i < 4; i++) {
    const right = sides[(i + 1) % 4],
      front = sides[i],
      corner = recess(i);
    const points: XY[] = corner
      ? [
          [corner[0], -front],
          [corner[0], -corner[1]],
          [right, -corner[1]],
        ]
      : [[right, -front]];
    for (const p of points) outline.push(rotate(p, i * Q));
  }
  const fingerprint = new Uint8Array(96 * 6);
  for (let i = 0; i < 96; i++)
    for (let j = 0; j < 6; j++) {
      const x = Math.floor(((i + 0.5) * w) / 96),
        y = Math.floor(((j + 2.5) * h) / 10);
      fingerprint[i * 6 + j] = lum[y * w + x];
    }
  return {
    id: frame.id,
    floor: frame.floor,
    hash,
    sense,
    angle: -angle,
    sides,
    outline,
    features: features(lum, w),
    fingerprint,
  };
}

// Corners on a cylindrical strip with local gradient histograms. Normalising
// the descriptors removes most exposure differences between bracketed views.
function features(im: Uint8Array, w: number): Feature[] {
  const h = w / 2,
    raw: { x: number; y: number; q: number }[] = [];
  const gx = new Float32Array(im.length),
    gy = new Float32Array(im.length);
  for (let i = w; i < im.length - w; i++) {
    gx[i] = im[i + 1] - im[i - 1];
    gy[i] = im[i + w] - im[i - w];
  }
  for (let y = Math.round(h * 0.18); y < h * 0.82; y += 2)
    for (let x = 2; x < w - 2; x += 2) {
      let a = 0,
        b = 0,
        d = 0;
      for (let j = -2; j <= 2; j++)
        for (let k = -2; k <= 2; k++) {
          const i = (y + j) * w + x + k,
            dx = gx[i],
            dy = gy[i];
          a += dx * dx;
          b += dy * dy;
          d += dx * dy;
        }
      const q = (a * b - d * d) / (a + b + 1);
      if (q > 650) raw.push({ x, y, q });
    }
  raw.sort((a, b) => b.q - a.q);
  const out: Feature[] = [],
    used = new Uint8Array(im.length);
  for (const { x, y } of raw) {
    if (used[y * w + x]) continue;
    for (let j = -7; j <= 7; j++) for (let k = -7; k <= 7; k++) used[(y + j) * w + ((x + k + w) % w)] = 1;
    const hist = new Float32Array(72);
    for (let dy = -12; dy < 12; dy++)
      for (let dx = -12; dx < 12; dx++) {
        const i = (y + dy) * w + ((x + dx + w) % w);
        const a = (Math.atan2(gy[i], gx[i]) * 8) / TAU + 8,
          v = Math.hypot(gx[i], gy[i]) * (1 - (dx * dx + dy * dy) / 350);
        const cell = 8 * (Math.floor((dy + 12) / 8) * 3 + Math.floor((dx + 12) / 8)),
          l = Math.floor(a);
        hist[cell + (l % 8)] += v * (1 + l - a);
        hist[cell + ((l + 1) % 8)] += v * (a - l);
      }
    const sum = hist.reduce((n, s) => n + s, 1);
    out.push({
      x: ((x + 0.5) / w - 0.5) * TAU,
      y: (0.5 - (y + 0.5) / h) * Math.PI,
      d: Uint8Array.from(hist, a => Math.round(255 * Math.sqrt(a / sum))),
    });
    if (out.length >= 320) break;
  }
  return out;
}

export function similarity(a: View, b: View) {
  let best = 1e9,
    rotation = 0;
  for (let k = 0; k < 96; k++) {
    let sum = 0;
    for (let j = 0; j < 576; j += 2)
      sum += Math.min(55, Math.abs(a.fingerprint[j] - b.fingerprint[(j + k * 6) % 576]));
    if (sum < best) {
      best = sum;
      rotation = k;
    }
  }
  return { error: best / 288, delta: (-rotation * TAU) / 96 };
}
type Match = { a: Feature; b: Feature };
export function correspondences(a: View, b: View) {
  const aa = a.features,
    bb = b.features;
  const nn = new Int32Array(bb.length).fill(-1),
    ds = new Float64Array(bb.length).fill(Infinity);
  const top: number[] = [];
  for (let i = 0; i < aa.length; i++) {
    const p = aa[i].d;
    let first = 1e9,
      next = 1e9,
      idx = -1;
    for (let j = 0; j < bb.length; j++) {
      const q = bb[j].d;
      let d = 0;
      for (let k = 0; k < p.length; k++) {
        d += (p[k] - q[k]) ** 2;
        if ((k & 15) === 15 && d >= next && d >= ds[j]) break;
      }
      if (d < ds[j]) {
        ds[j] = d;
        nn[j] = i;
      }
      if (d < first) {
        next = first;
        first = d;
        idx = j;
      } else if (d < next) next = d;
    }
    top.push(first < next * 0.74 && first < 42000 ? idx : -1);
  }
  const pairs: Match[] = [];
  top.forEach((j, i) => {
    if (j !== -1 && nn[j] === i) pairs.push({ a: aa[i], b: bb[j] });
  });
  return pairs;
}

export type Registration = {
  dx: number;
  dz: number;
  yaw: number;
  support: number;
  error: number;
  span: number;
};
function range(v: View, f: Feature) {
  const a = f.x + v.angle,
    sine = Math.sin(a),
    cosine = Math.cos(a);
  const d = Math.min(
    v.sides[sine > 0 ? 1 : 3] / Math.max(0.001, Math.abs(sine)),
    v.sides[cosine > 0 ? 0 : 2] / Math.max(0.001, Math.abs(cosine)),
    (f.y > 0 ? HEIGHT - EYE : EYE) / Math.max(0.001, Math.abs(Math.tan(f.y))),
  );
  return [d * sine, -d * cosine, d * Math.tan(f.y)];
}

// Estimate the relative pose of two level sweeps. Test quarter-turn hypotheses
// against the actual feature bearings, then refine the baseline and heading.
// A matching colour histogram or similarly sized room alone never fuses views.
export function pair(a: View, b: View, pairs = correspondences(a, b)): Registration | null {
  if (a.hash === b.hash) return { dx: 0, dz: 0, yaw: 0, support: 1000, error: 0, span: 12 };

  if (pairs.length < 9) return null;
  const rays = pairs.map(p => ({
    ray: range(a, p.a),
    u: p.b.x,
    v: p.b.y,
    sector: Math.floor(((p.a.x + Math.PI) * 12) / TAU),
  }));
  let best: Registration | null = null,
    bestScore = -1;
  for (let k = 0; k < 4; k++) {
    const sides = a.sides.map((_, i) => b.sides[(i + 4 - k) % 4]);
    const dims = (i: number) => Math.abs(Math.log((sides[i] + sides[i + 2]) / (a.sides[i] + a.sides[i + 2])));
    if (Math.max(dims(0), dims(1)) > 0.29) continue;
    const right = a.sides[1] - sides[1],
      left = sides[3] - a.sides[3],
      front = sides[0] - a.sides[0],
      back = a.sides[2] - sides[2];
    const yaw = b.angle + k * Q;
    let dx = (right + left) / 2,
      dz = (front + back) / 2,
      theta = yaw;
    function score(x: number, z: number, y: number, limit: number) {
      let val = 0,
        count = 0,
        res = 0;
      const sectors = new Set<number>();
      for (const {
        ray: [rx, rz, h],
        u,
        v,
        sector,
      } of rays) {
        const ux = rx - x,
          uz = rz - z;
        const hor = turn(Math.atan2(ux, -uz) - y - u) * Math.cos(v);
        const vert = Math.atan2(h, Math.hypot(ux, uz)) - v;
        const d = hor * hor + vert * vert;
        if (d < limit * limit) {
          val += 1 - Math.sqrt(d) / limit;
          count++;
          res += d;
          sectors.add(sector);
        }
      }
      return { val, count, res, spread: sectors.size };
    }
    for (const [step, angle, limit] of [
      [0.24, 0.045, 0.17],
      [0.12, 0.022, 0.105],
      [0.055, 0.012, 0.065],
      [0.025, 0.0055, 0.048],
      [0.011, 0.002, 0.04],
    ]) {
      let pick = -1,
        choice = [dx, dz, theta];
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++)
          for (let r = -1; r <= 1; r++) {
            const x = dx + i * step,
              z = dz + j * step,
              y = theta + r * angle;
            const q = score(x, z, y, limit);
            if (q.val > pick) {
              pick = q.val;
              choice = [x, z, y];
            }
          }
      [dx, dz, theta] = choice;
    }
    const q = score(dx, dz, theta, 0.052);
    const error = Math.sqrt(q.res / Math.max(q.count, 1));
    if (
      q.count >= 8 &&
      q.count >= pairs.length * 0.32 &&
      q.spread >= 7 &&
      (q.count >= 36 || q.spread >= 9) &&
      q.val > bestScore &&
      error < 0.038
    ) {
      best = { dx, dz, yaw: turn(theta - a.angle), support: q.count, error, span: q.spread };
      bestScore = q.val;
    }
  }
  return best;
}

// If a door gives the two cameras a common view but the room shells do
// not coincide, vote for the translation bearing using level epipolar rays.
// Prefer no connection over a made-up connection based on import order.
export function throughDoor(a: View, b: View, matches = correspondences(a, b)): Link | null {
  const pairs = matches.filter(t => t.a.y * t.b.y > 0 && Math.min(Math.abs(t.a.y), Math.abs(t.b.y)) > 0.045);
  if (pairs.length < 14) return null;
  const candidates: { n: number; phi: number; theta: number }[] = [];
  for (let k = 0; k < 4; k++) {
    const theta = b.angle - a.angle + k * Q;
    const rows = pairs
      .map(({ a: p, b: q }) => {
        const u = p.x,
          v = q.x + theta,
          d = 1 / Math.abs(Math.tan(p.y)),
          e = 1 / Math.abs(Math.tan(q.y));
        const x = d * Math.sin(u) - e * Math.sin(v),
          z = -d * Math.cos(u) + e * Math.cos(v);
        return { phi: Math.atan2(x, -z), d: Math.hypot(x, z), u, v };
      })
      .filter(r => r.d > 1.2 && r.d < 70);
    let n = 0,
      phi = 0;
    for (const r of rows) {
      const hit = rows.filter(
        t =>
          Math.abs(turn(r.phi - t.phi)) < 0.085 &&
          (Math.abs(turn(t.u - r.phi)) < 0.72 || Math.abs(turn(t.v - r.phi - Math.PI)) < 0.72),
      );
      if (hit.length > n && new Set(hit.map(m => Math.round(m.u * 22))).size >= 4) {
        n = hit.length;
        phi = Math.atan2(
          hit.reduce((s, t) => s + Math.sin(t.phi), 0),
          hit.reduce((s, t) => s + Math.cos(t.phi), 0),
        );
      }
    }
    candidates.push({ n, theta, phi });
  }
  const [first, second] = candidates.sort((x, y) => y.n - x.n);
  return first.n >= Math.max(12, pairs.length * 0.45, second.n * 1.55)
    ? { a: a.id, b: b.id, yaw: turn(first.phi), target: turn(first.phi - first.theta) }
    : null;
}

// The structural detector is calibrated on a 768 px view. Retain that
// angular scale while extracting an independent fine-scale descriptor set.
// Inference and stereo receive the original 1536 px analysis frame.
export function scanDetailed(frame: Frame, ranges?: Float32Array) {
  if (frame.width !== 1536) return scan(frame, ranges);
  const w = frame.width,
    px = frame.pixels,
    coarse = new Uint8ClampedArray((w * w) / 2);
  const lum = new Uint8Array((w * w) / 2);
  for (let i = 0; i < lum.length; i++)
    lum[i] = (54 * px[4 * i] + 183 * px[4 * i + 1] + 19 * px[4 * i + 2]) >> 8;
  for (let y = 0; y < w / 2; y += 2)
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4,
        j = y * w + 2 * x;
      for (let k = 0; k < 3; k++)
        coarse[j + k] = (px[i + k] + px[i + k + 4] + px[i + k + 4 * w] + px[i + k + 4 * w + 4] + 2) >> 2;
      coarse[j + 3] = 255;
    }
  const view = scan({ ...frame, width: w / 2, pixels: coarse }, ranges);
  if (!view) return scan(frame, ranges);
  view.fine = features(lum, w);
  return view;
}
