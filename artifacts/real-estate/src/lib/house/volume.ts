import { fitFronts } from "./fronts";
import { fitPanels } from "./panels";
import { bounds, type Relief } from "./atlas";
import { W, H, type Shot } from "./field";
import { TAU, clamp, covers, wallDistance, type Space } from "./geometry";

// Temporary, signed occupancy on a metric lattice. There may be several
// occupied intervals on a vertical line. Neither voxels nor raw depth maps
// leave the editor.
export type Volume = {
  w: number;
  h: number;
  ny: number;
  x0: number;
  z0: number;
  dx: number;
  dz: number;
  dy: number;
  field: Float32Array;
  // Internal authoring data. Only UV island / wall pairs are published.
  returns?: { wall: number; left: number; right: number; deep: number }[];
};
const clip = (x: number) => Math.max(-1, Math.min(1, x));

export function integrate(
  room: Space,
  prior: Relief,
  shots: Shot[],
  step: number,
  photos: Uint8Array[] = [],
) {
  const { left, top, right, bottom } = bounds(room);
  const w = Math.ceil((right - left) / step) + 1,
    h = Math.ceil((bottom - top) / step) + 1;
  const dx = (right - left) / (w - 1),
    dz = (bottom - top) / (h - 1),
    dy = step,
    ny = Math.min(32, Math.ceil(Math.min(room.height - 0.12, dy <= 0.085 ? 1.68 : 1.32) / dy) + 2);
  const height = atob(prior.data);
  const cap = new Float32Array(w * h);
  const field = new Float32Array(w * h * ny).fill(-1);
  const source = shots.map(t => ({
    ...t,
    wall: Float32Array.from({ length: W }, (_, i) =>
      wallDistance(room.walls, t.c, TAU * ((i + 0.5) / W - 0.5) + t.c.offset),
    ),
    u: 0,
    r: 0,
    wt: 0,
  }));
  for (let j = 1; j < h - 1; j++)
    for (let i = 1; i < w - 1; i++) {
      const k = i + j * w;
      const u = Math.round(((prior.w - 1) * i) / (w - 1)),
        v = Math.round(((prior.h - 1) * j) / (h - 1));
      cap[k] = height.charCodeAt(v * prior.w + u) * 0.01;
    }
  // Low protrusions near the wall are a common depth bias on glossy
  // floors. Require independent support or a contiguous raised plateau.
  const original = cap.slice();
  for (let j = 2; j < h - 2; j++)
    for (let i = 2; i < w - 2; i++) {
      const k = i + w * j;
      if (!original[k]) continue;
      const reach = Math.round(0.155 / step);
      let n = 0,
        m = 0,
        hs = 0,
        weight = 0,
        hi = 0;
      for (let v = -reach; v <= reach; v++)
        for (let u = -reach; u <= reach; u++) {
          const y = original[k + u + v * w];
          n++;
          if (!y) continue;
          m++;
          if (y > 0.36) hi++;
          if (Math.abs(y - original[k]) < 0.13) {
            hs += y;
            weight++;
          }
        }
      if (m < n * 0.4 || (original[k] < 0.35 && hi < n * 0.25 && m < n * 0.8)) {
        cap[k] = 0;
        continue;
      }
      cap[k] = 0.42 * original[k] + (0.58 * hs) / weight;
    }
  const plane = w * h;
  for (let j = 2; j < h - 2; j++)
    for (let i = 2; i < w - 2; i++) {
      const k = i + w * j,
        upper = cap[k];
      // Narrow band around the coarse, robust silhouette. A railing, wall
      // or window without a foreground silhouette must not become furniture.
      const max = Math.max(upper, cap[k - 1], cap[k + 1], cap[k - w], cap[k + w]);
      if (max < 0.14) continue;
      const x = left + i * dx,
        z = top + j * dz;
      if (!covers(room.walls, x, z)) continue;
      let near = Infinity;
      for (const p of source) {
        const { c } = p,
          r = (p.r = Math.hypot(x - c.x, z - c.z));
        near = Math.min(near, r);
        const u = (p.u = Math.floor((1.5 + (Math.atan2(x - c.x, c.z - z) - c.offset) / TAU) * W) % W);
        p.wt = r + 0.07 < p.wall[u] && r < 5.5 ? 1 / (0.65 + 0.38 * r * r) : 0;
      }
      if (near < 0.31) continue;
      const margin = Math.min(0.17, max * 0.37);
      for (let y = 1; y < ny - 1; y++) {
        const Y = (y - 0.5) * dy;
        if (Y > max + margin) break;
        let mass = 0,
          sdf = 0,
          weight = 0,
          free = 0,
          blocked = 0,
          band = 0;
        for (const p of source) {
          if (!p.wt) continue;
          const r = p.r,
            q = Y - p.c.y,
            len = Math.sqrt(q * q + r * r);
          const v = H / 2 - (Math.atan2(q, r) * W) / TAU;
          const row = Math.floor(v);
          const a = p.depth[row * W + p.u];
          if (!a) continue;
          const noise = 0.043 + 0.045 * r;
          const delta = (len - a) / noise;
          if (delta < -1.1) {
            free += p.wt * Math.min(1, (-delta - 1.1) * 0.92);
          } else if (delta > 1.6) {
            blocked += p.wt;
          }
          // Truncate behind each observed surface. Another camera, rather
          // than a ray through the occluder, can then explain its far side.
          if (delta > 2.45) continue;
          const conf = p.wt * (delta > 1 ? Math.max(0, 1 - (delta - 1) / 1.45) : 1);
          const proximity = 1 / (1 + delta * delta);
          mass += p.wt * proximity;
          sdf += conf * clip((delta + 0.3) * 0.7);
          weight += conf;
          if (Math.abs(delta) < 1.05) band++;
        }
        const yBand = clip((upper - Y) / (dy * 1.7));
        const tsdf = sdf / (weight + 0.015);
        // Occluded space is unknown. Keep the support prior there and
        // only carve under an overhang along an observed line of sight.
        const confidence = clamp((weight - 0.035) * 2.45, 0, 1);
        let value = 0.48 * yBand + confidence * (0.53 * tsdf + 0.2 * Math.min(1, mass * 2));
        if (free > 0.06) value -= 0.71 * clamp((free - 0.06 - mass * 0.67) / (0.19 + 0.08 * blocked), 0, 1);
        if (!upper) value -= 0.2;
        if (upper && Y > upper + dy && !band) value = -0.7;
        if (!upper && band < 2) value = -0.8;
        // Respect an observed planar top even when a different view sees its
        // background through a narrow gap. Keep the isolated undercuts below.
        if (upper > 0.29 && Math.abs(upper - Y) < dy * 1.5) {
          const edge = clip((upper - Y) / dy);
          if (free < 0.31 || weight < 0.56 || Y > upper) value = 0.31 * value + 0.69 * edge;
        }
        if (upper && Y > upper - 0.085 && Y < upper - 0.01 && free < 0.58) value = Math.max(0.1, value);
        field[k + plane * y] = clip(value);
      }
    }
  // Smooth the signed field before meshing. Retain discontinuities at
  // thick surfaces, remove isolated voxels and unsupported floating islands.
  const dirs = [1, -1, w, -w, plane, -plane];
  const read = field.slice();
  for (let y = 1; y < ny - 1; y++)
    for (let j = 1; j < h - 1; j++)
      for (let i = 1; i < w - 1; i++) {
        const k = i + j * w + y * plane;
        let sum = 0,
          n = 0;
        for (const d of dirs) {
          sum += read[k + d];
          if (read[k + d] > 0) n++;
        }
        field[k] = n === 0 ? -0.72 : 0.48 * read[k] + (0.52 * sum) / 6;
      }
  const seen = new Uint8Array(field.length),
    queue = new Int32Array(field.length);
  for (let i = 0; i < field.length; i++) {
    if (seen[i] || field[i] <= 0) continue;
    seen[i] = 1;
    queue[0] = i;
    let size = 1,
      lowest = ny,
      tallest = 0;
    for (let j = 0; j < size; j++) {
      const k = queue[j],
        y = Math.floor(k / plane);
      lowest = Math.min(lowest, y);
      tallest = Math.max(tallest, y);
      for (const d of dirs)
        if (!seen[k + d] && field[k + d] > 0) {
          seen[k + d] = 1;
          queue[size++] = k + d;
        }
    }
    const volume = size * dx * dz * dy;
    if (volume < 0.048 || (lowest > 2 && volume < 0.115) || tallest * dy < 0.31)
      for (let j = 0; j < size; j++) field[queue[j]] = -0.6;
  }
  // Remove closed cavities that cannot be seen by any camera.
  seen.fill(0);
  let front = 0,
    tail = 0;
  for (let k = 0; k < plane; k++) {
    seen[k] = 1;
    queue[tail++] = k;
  }
  while (front < tail) {
    const q = queue[front++];
    for (const j of dirs) {
      const b = q + j;
      if (b >= 0 && b < field.length && !seen[b] && field[b] <= 0) {
        seen[b] = 1;
        queue[tail++] = b;
      }
    }
  }
  for (let j = 0; j < field.length; j++) if (!seen[j] && field[j] <= 0) field[j] = 0.45;
  const volume = { field, dx, dz, dy, w, h, ny, x0: left, z0: top };
  fitPanels(room, volume, cap, shots, photos);
  // Unsupported small islands along a wall are often a projection of an
  // occluder (or its reflection). Require two distinct, unobstructed views.
  const used = new Uint8Array(plane);
  for (let k = 0; k < plane; k++) {
    if (used[k]) continue;
    const occupied = (n: number) => {
      for (let i = ny - 2; i >= 1; i--) if (field[i * plane + n] > 0) return i;
      return 0;
    };
    if (!occupied(k)) continue;
    const ids = [k];
    used[k] = 1;
    for (const i of ids)
      for (const q of [i - 1, i + 1, i - w, i + w]) {
        if (!used[q] && occupied(q)) {
          used[q] = 1;
          ids.push(q);
        }
      }
    if (ids.length * dx * dz > 1.02) continue;
    let edge = 0;
    const votes = new Uint16Array(shots.length);
    const silhouette = new Uint16Array(shots.length);
    let stable = 0;
    const peaks = ids.map(k => occupied(k)).sort((a, b) => a - b);
    const mode = peaks[Math.floor(peaks.length / 2)];
    for (const i of ids) {
      const x = left + (i % w) * dx,
        z = top + Math.floor(i / w) * dz;
      const y = (occupied(i) - 0.48) * dy;
      if (Math.abs(occupied(i) - mode) <= 1) stable++;
      if (Math.min(x - left, z - top, right - x, bottom - z) < 0.54) edge++;
      for (let j = 0; j < shots.length; j++) {
        const { c, depth } = shots[j],
          r = Math.hypot(x - c.x, z - c.z);
        if (r > 4.5) continue;
        const u = Math.floor(W * (1.5 + (Math.atan2(x - c.x, c.z - z) - c.offset) / TAU)) % W;
        let hit = false;
        for (const a of [y, y * 0.76]) {
          const v = Math.floor((0.5 - Math.atan2(a - c.y, r) / Math.PI) * H),
            d = depth[v * W + u];
          if (d > 0 && Math.abs(d - Math.hypot(r, a - c.y)) < 0.12 + 0.067 * r) {
            hit = true;
            break;
          }
        }
        if (hit) votes[j]++;
        // A true independent silhouette has a measured top followed
        // by more distant surfaces. Reflections and door jambs can agree
        // at a single height while never showing a free upper contour.
        const row = Math.floor((0.5 - Math.atan2(y - c.y, r) / Math.PI) * H);
        const behind = row - clamp(Math.ceil(7 / (r + 0.12)), 3, 12);
        const top = depth[row * W + u],
          back = depth[behind * W + u];
        if (
          top > 0 &&
          back > 0 &&
          Math.abs(top - Math.hypot(r, y - c.y)) < 0.1 + 0.06 * r &&
          back * Math.cos((0.5 - (behind + 0.5) / H) * Math.PI) > r + 0.11 + 0.037 * r
        )
          silhouette[j]++;
      }
    }
    const unverified = edge > 0.23 * ids.length && votes.filter(q => q > 0.19 * ids.length).length < 2;
    const weakContour =
      edge > 0.20 * ids.length &&
      stable < 0.82 * ids.length &&
      !silhouette.some(count => count > ids.length * 0.25) &&
      silhouette.filter(count => count > ids.length * 0.19).length < 2;
    if (unverified || weakContour)
      for (const i of ids) for (let j = 1; j < ny - 1; j++) field[i + plane * j] = -0.8;
  }

  fitFronts(room, volume, shots, photos);
  return volume;
}

import type { Point, Face, Surface } from "./net";

// Dual grid surface nets. One vertex per cut cell, shared by its incident
// quads. Interpolate actual zero crossings instead of emitting cube faces.
export function extract(v: Volume): Surface | undefined {
  const { w, h, ny, x0, z0, dx, dz, dy, field } = v,
    plane = w * h;
  const offsets = [0, 1, plane, plane + 1, w, w + 1, w + plane, w + plane + 1],
    strides = [1, plane, w];
  const edges: number[][] = [];
  for (let a = 0; a < 8; a++) for (const stride of [1, 2, 4]) if (!(a & stride)) edges.push([a, a + stride]);
  const codes: number[] = [],
    xyz: Point[] = [],
    faces: Face[] = [],
    ids = new Int32Array(field.length).fill(-1);
  const values = new Float32Array(8);
  for (let z = 0; z < h - 1; z++)
    for (let y = 0; y < ny - 1; y++)
      for (let x = 0; x < w - 1; x++) {
        const k = x + z * w + y * plane;
        let bits = 0;
        for (let a = 0; a < 8; a++) if ((values[a] = field[k + offsets[a]]) > 0) bits |= 1 << a;
        if (bits === 0 || bits === 255) continue;
        let fx = 0,
          fy = 0,
          fz = 0,
          n = 0;
        for (const [a, b] of edges) {
          if (values[a] > 0 === values[b] > 0) continue;
          const s = values[a] / (values[a] - values[b]);
          fx += (a & 1) + (b - a === 1 ? s : 0);
          fy += ((a >> 1) & 1) + (b - a === 2 ? s : 0);
          fz += ((a >> 2) & 1) + (b - a === 4 ? s : 0);
          n++;
        }
        ids[k] = xyz.length;
        codes.push((z * ny + y) * w + x, 0);
        xyz.push([x0 + (x + fx / n) * dx, Math.max(0.002, (y + fy / n - 0.5) * dy), z0 + (z + fz / n) * dz]);
        if (xyz.length > 32000) return;
        for (let axis = 0; axis < 3; axis++) {
          if (field[k] > 0 === field[k + strides[axis]] > 0) continue;
          const sign = field[k] > 0 ? 1 : -1;
          if (axis === 1 && y === 0) continue; // the support plane hides the underside
          const u = strides[(axis + 1) % 3],
            t = strides[(axis + 2) % 3];
          const idx = [ids[k], ids[k - u], ids[k - u - t], ids[k - t]];
          if (idx.some(i => i < 0)) continue;
          if (sign < 0) idx.reverse();
          faces.push({ idx, axis, sign });
          codes[codes.length - 1] |= (1 << axis) | (sign < 0 ? 8 : 0);
        }
      }
  if (faces.length < 24) return;
  // Two constrained Laplacian passes remove the grid silhouette. The
  // displacement bound keeps recovered edges near their measurements.
  const neighbours = xyz.map(() => [] as number[]);
  for (const { idx } of faces) for (let i = 0; i < 4; i++) neighbours[idx[i]].push(idx[(i + 1) % 4]);
  const raw = xyz.slice();
  for (const strength of [0.54, 0.42, -0.28, 0.38]) {
    const prev = xyz.slice();
    for (const [i, row] of neighbours.entries())
      if (row.length) {
        const point = prev[i].slice() as Point;
        for (let a = 0; a < 3; a++) {
          let sum = 0;
          for (const j of row) sum += prev[j][a];
          const margin = (a === 1 ? dy : dx) * 0.53;
          point[a] = clamp(
            point[a] + strength * (sum / row.length - point[a]),
            raw[i][a] - margin,
            raw[i][a] + margin,
          );
        }
        point[1] = raw[i][1] < dy * 0.54 ? 0.002 : Math.max(0.002, point[1]);
        xyz[i] = point;
      }
  }
  const normals: Point[] = xyz.map(() => [0, 0, 0]);
  for (const f of faces) {
    const [a, b, c, d] = f.idx.map(i => xyz[i]);
    const n: Point = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const s = (i + 1) % 3,
        t = (i + 2) % 3;
      n[i] = (c[s] - a[s]) * (d[t] - b[t]) - (c[t] - a[t]) * (d[s] - b[s]);
    }
    for (const k of f.idx) for (let h = 0; h < 3; h++) normals[k][h] += n[h];
  }
  for (const n of normals) {
    const norm = Math.hypot(...n) || 1;
    for (let i = 0; i < 3; i++) n[i] /= norm;
  }
  return { xyz, faces, normals, codes };
}
