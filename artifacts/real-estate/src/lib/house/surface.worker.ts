// Bake visible texels from registered panoramas into a single light-weight
// material per room. Nothing from this worker runs in the public panorama.
import { extract, type Volume } from "./volume";
import { encode, decode } from "./net";
import { unwrap, type Skin } from "./unwrap";
import { paint, complete, shadeColumn } from "./paint";
import { chart, surfacePoint, type Block, type Patch, type Relief } from "./atlas";
import { wallDistance, TAU, type Camera, type Space } from "./geometry";

type Input =
  | {
      type: "begin";
      room: Space;
      blocks: Block[];
      size: number;
      automatic: boolean;
      refineSurfaces?: boolean;
      volume?: Volume;
      relief?: Relief;
    }
  | { type: "photo"; camera: Camera; width: number; pixels: Uint8ClampedArray; range?: Float32Array }
  | { type: "finish" };
let size = 0,
  automatic = false,
  room: Space,
  planes: Patch[],
  blocks: Block[],
  rgba: Uint8ClampedArray,
  score: Float32Array;
let vol: Volume | undefined, skin: Skin | undefined, encoded: string | undefined;
let grid: Relief | undefined;
let detailed = false;
let elevation = "";
function heightAt(u: number, v: number) {
  if (!grid || u < 0 || u >= 1 || v < 0 || v >= 1) return 0;
  const x = u * (grid.w - 1),
    z = v * (grid.h - 1),
    ix = Math.floor(x),
    iz = Math.floor(z),
    a = x - ix,
    b = z - iz,
    k = iz * grid.w + ix;
  const row = (k: number) => elevation.charCodeAt(k) * (1 - a) + elevation.charCodeAt(k + 1) * a;
  return 0.01 * ((1 - b) * row(k) + b * row(k + grid.w));
}
const pi = Math.PI;
const wrap = (n: number) => n - Math.floor(n);

// Spherical z-buffer. Intersect each horizontal bearing with the shell and
// the occupied vertical intervals, then rasterise those intervals by pitch.
// A rear wall cannot pick up a bed or a shelf in front of it.
function visibility(c: Camera, w: number) {
  const h = w / 2,
    depth = new Float32Array(w * h),
    owners = new Uint8Array(w * h);
  const slopes = Float32Array.from({ length: h }, (_, k) => Math.tan((0.5 - (k + 0.5) / h) * pi));
  const convex =
    room.walls.length === 4 &&
    room.walls.every(([x, z], i, a) => x === a[(i + 1) % 4][0] || z === a[(i + 1) % 4][1]);
  for (let x = 0; x < w; x++) {
    const a = ((x + 0.5) / w - 0.5) * TAU,
      invX = 1 / Math.sin(a),
      invZ = -1 / Math.cos(a);
    const wall = convex ? Infinity : wallDistance(room.walls, c, a);
    const offset = x * h;
    depth.fill(wall, offset, offset + h);
    if (vol) shadeColumn(vol, c, 1 / invX, 1 / invZ, wall, h, offset, depth, owners);
    if (grid) {
      const floor = planes[0];
      let start = h;
      for (let r = 0.2; r < Math.min(wall, Math.hypot(floor.w, floor.h)); r += 0.028) {
        const y = heightAt((c.x + r / invX - floor.x) / floor.w, (c.z + r / invZ - floor.z) / floor.h);
        if (y < 0.06) continue;
        const first = Math.floor(h * (0.5 - Math.atan2(y - c.y, r) / pi));
        if (first >= start) continue;
        const end = Math.min(start, Math.ceil(h * (0.5 + Math.atan2(c.y, r) / pi)));
        depth.fill(r, offset + first, offset + end);
        owners.fill(1, offset + first, offset + end);
        start = first;
      }
    }
    for (let j = 0; j < blocks.length; j++) {
      const b = blocks[j];
      const x0 = (b[0] - c.x) * invX,
        x1 = (b[2] - c.x) * invX,
        z0 = (b[1] - c.z) * invZ,
        z1 = (b[3] - c.z) * invZ;
      const near = Math.max(0.001, Math.min(x0, x1), Math.min(z0, z1)),
        far = Math.min(Math.max(x0, x1), Math.max(z0, z1));
      if (near >= far) continue;
      const lo = b[5] - c.y,
        hi = b[4] - c.y;
      const y0 = Math.max(0, Math.floor((0.5 - Math.atan2(hi, hi > 0 ? near : far) / pi) * h));
      const y1 = Math.min(h - 1, Math.ceil((0.5 - Math.atan2(lo, lo < 0 ? near : far) / pi) * h));
      for (let y = y0; y <= y1; y++) {
        const slope = slopes[y],
          d = Math.max(near, Math.min(lo / slope, hi / slope)),
          i = offset + y;
        if (d < depth[i] && d <= far + 0.012) {
          depth[i] = d;
          owners[i] = j + 1;
        }
      }
    }
  }
  return { depth, owners };
}
// The volume is coarser than the texture. A foreground object can therefore
// also land on the surrounding wall. Find the top visible edge for each
// bearing, expand it in metres, and reproject that margin in angular units.
// Store distance too, so views from the other side can still see the wall.
function envelope(depth: Float32Array, owners: Uint8Array, h: number, step: number) {
  const w = 2 * h;
  const edge = new Int32Array(w).fill(h);
  const near = new Float32Array(w).fill(Infinity);
  for (let a = 0; a < w; a++) {
    const col = h * a;
    for (let y = Math.floor(h * 0.43); y < h; y++) {
      if (!owners[col + y]) continue;
      const r = depth[col + y];
      if (!Number.isFinite(r) || r <= 0.1) continue;
      const pad = Math.min(h * 0.14, (Math.atan2(Math.min(0.23, step * 2.85), r) * h) / pi);
      const side = Math.ceil(0.9 * pad);
      for (let k = -side; k <= side; k++) {
        const b = (a + w + k) % w;
        const limit = Math.floor(y - pad * (1 - (0.29 * Math.abs(k)) / side));
        if (limit < edge[b] || (edge[b] === limit && near[b] > r)) {
          near[b] = r;
          edge[b] = limit;
        }
      }
      break;
    }
  }
  return { edge, near };
}

function project(c: Camera, width: number, source: Uint8ClampedArray, range?: Float32Array) {
  const horizon = size >= 1280 ? 1024 : 640,
    half = horizon / 2;
  const { depth, owners } = visibility(c, horizon);
  const layer = vol && range ? envelope(depth, owners, half, vol.dy) : undefined;
  if (skin && range) paint(skin, c, rgba, score, width, source, horizon, depth, range);
  const occluded = (index: number, r: number) => owners[index] && depth[index] + 0.035 < r;
  for (const p of planes) {
    const obj = p.block,
      own = obj ? blocks.indexOf(obj) + 1 : 0;
    if (obj && !(obj[8] & (1 << p.side!))) continue;
    const cx = p.x + p.w * 0.5 * p.ux,
      cz = p.z + p.w * 0.5 * p.uz + (p.horizontal ? p.h * 0.5 : 0);
    const cy = p.y + (p.horizontal ? 0 : p.h * 0.5);
    const facing = p.horizontal ? c.y - cy : -(c.x - cx) * p.uz + (c.z - cz) * p.ux;
    if (facing < 0.012) continue;
    const center = Math.hypot(cx - c.x, cz - c.z, cy - c.y);
    // A planar textile must not switch photographs in the middle of a fold.
    // When an upright component touches one end of the support, look along
    // the surface from its free end. Reject views from behind that component.
    let rank = facing / (0.28 + center * center);
    if (automatic && obj && p.horizontal && obj[5] > 0 && Math.max(p.w, p.h) > 1) {
      const back = blocks.find(
        b =>
          b !== obj &&
          Math.abs(b[5] - obj[4]) < 0.035 &&
          b[4] - obj[4] > 0.19 &&
          b[0] >= obj[0] &&
          b[2] <= obj[2] &&
          b[1] >= obj[1] &&
          b[3] <= obj[3],
      );
      if (back) {
        const vx = cx - (back[0] + back[2]) / 2,
          vz = cz - (back[1] + back[3]) / 2;
        const align = (vx * (c.x - cx) + vz * (c.z - cz)) / (Math.hypot(vx, vz) * center + 1e-7);
        rank *= 0.03 + Math.max(0, align) ** 2;
      }
    }
    const ratio = obj?.[8] ? (automatic ? 0 : 0.18) : p.horizontal ? 0.92 : 0.45;
    for (let j = 0; j < p.sh; j++) {
      const v = (j + 0.5) / p.sh;
      for (let k = 0; k < p.sw; k++) {
        const { x, y: base, z } = surfacePoint(p, (k + 0.5) / p.sw, v);
        const y = grid && p.horizontal ? heightAt((k + 0.5) / p.sw, v) : base;
        const dx = x - c.x,
          dy = y - c.y,
          dz = z - c.z;
        const r2 = dx * dx + dz * dz,
          r = Math.sqrt(r2);
        if (r < 0.09 && p.horizontal && !obj) continue;
        if (detailed && p.horizontal && !obj && y === 0 && r > 3.16) continue;
        const i = (j + p.py) * size + k + p.px;
        const floor = !obj && p.horizontal;
        const quality = (ratio * facing) / (0.24 + r2 + dy * dy) + (1 - ratio) * rank;
        // A whole vertical column shares the same view preference. Picking a
        // different camera at eye level would cut circular seams in the wall.
        const wall = !floor && !obj;
        let q = floor
          ? Math.min(1, (r - 0.09) / 0.58) * quality ** 3
          : wall
            ? (facing / (0.36 + r2)) ** 3
            : quality;
        if (wall && detailed) {
          const proximity = facing / (0.32 + r2);
          const fixed = facing / (0.32 + center * center);
          q = (0.35 * proximity + 0.65 * fixed) ** 3;
        }
        if (obj && q <= score[i]) continue;
        const a = Math.atan2(dx, -dz) / TAU + 0.5,
          t = 0.5 - Math.atan2(dy, r) / pi;
        const d = (Math.floor(a * horizon) % horizon) * half + Math.min(half - 1, Math.floor(t * half));
        if ((grid || skin) && range) {
          const u = wrap(a - c.offset / TAU);
          const n = Math.round(Math.sqrt(2 * range.length));
          const ref = range[Math.floor(u * n) + n * Math.min(n / 2 - 1, Math.floor((t * n) / 2))];
          const length = Math.sqrt(r2 + dy * dy),
            gap = ref ? length - ref : 0;
          const front = owners[d] !== 0;
          if (depth[d] + (front && y > 0.07 ? 0.14 : 0.075) + 0.012 * r < r) continue;
          if (!y && gap > 0.17 + 0.085 * length) continue;
          if (wall && gap > 0.34 + 0.21 * length) continue;
          q /= 1 + Math.max(0, gap - 0.05) ** 2 * (floor ? 32 : 4);
          if (layer && wall && y < c.y) {
            const bearing = Math.floor(d / half);
            if (d % half >= layer.edge[bearing] && layer.near[bearing] + 0.13 < r) continue;
          }
          if (skin && floor) {
            if (front && depth[d] + 0.03 < r) continue;
            if (gap > 0.075 + 0.051 * length) continue;
            // Check radial depth change against a level floor. A vertical
            // surface close to the perimeter must not print on the ground.
            const row0 = Math.floor((t * n) / 2);
            if (ref && row0 > 5 && row0 + 5 < n / 2 && r > 0.48) {
              const i0 = Math.floor(u * n) + row0 * n;
              const hi = range[i0 - 5 * n],
                lo = range[i0 + 4 * n];
              const expect = (((9 * TAU) / n) * length * r) / c.y;
              if (hi > 0 && lo > 0) {
                const slope = (hi - lo) / expect;
                if (slope < 0.38 || (slope < 0.64 && gap > 0.045)) continue;
                q /= 1 + Math.min(5, (slope - 1) ** 2 * 3);
              }
            }
            const margin = Math.min(12, Math.max(2, Math.ceil((0.095 * horizon) / TAU / (r + 0.12))));
            const side = margin * half;
            const row = d % half;
            if (
              occluded((d + side) % depth.length, r) ||
              occluded((d + depth.length - side) % depth.length, r) ||
              occluded(d - Math.min(margin, row), r) ||
              occluded(d + Math.min(margin, half - row - 1), r)
            )
              continue;
          }
          if (floor && y > 0.05) {
            const step = 0.04;
            const u = (k + 0.5) / p.sw;
            const nx = heightAt(u - step / p.w, v) - heightAt(u + step / p.w, v);
            const nz = heightAt(u, v - step / p.h) - heightAt(u, v + step / p.h);
            const dot = (-dx * nx - dz * nz - dy * 2 * step) / Math.sqrt(nx * nx + nz * nz + 4 * step * step);
            if (dot < -0.07) continue;
            q *= Math.max(0.015, dot / length) ** 2 / (1 + Math.abs(gap) * 3);
          }
        } else {
          if ((!own || owners[d] !== own) && depth[d] + 0.025 + r * 0.018 < r) continue;
          if (!obj && owners[d] && depth[d] + 0.005 < r) continue;
          if (
            !obj &&
            ((owners[d + 2] && depth[d + 2] + 0.05 < r) || (owners[d - 2] && depth[d - 2] + 0.05 < r))
          )
            continue;
          // Dilate the occluder on the receiving plane only. Small pose
          // residuals otherwise duplicate highlights on the wall or floor.
          if ((automatic || detailed) && !obj && blocks.length) {
            const margin = floor ? (detailed ? 0.206 : 0.11) : detailed ? 0.128 : 0.08;
            const step = Math.min(14, Math.max(2, Math.ceil((margin * horizon) / (TAU * (r + 0.08)))));
            const column = d - (d % half);
            const before = d - step * half,
              after = d + step * half;
            if (
              occluded(before < 0 ? before + depth.length : before, r) ||
              occluded(after >= depth.length ? after - depth.length : after, r) ||
              occluded(Math.max(column, d - step), r) ||
              occluded(Math.min(column + half - 1, d + step), r)
            )
              continue;
          }
        }
        if (detailed && !obj) q *= Math.sqrt(q);
        const u = wrap(a - c.offset / TAU) * width - 0.5;
        // Keep the tripod and the panorama nadir away from the floor finish.
        const tv = floor ? Math.min(t, 0.937) : t;
        const py = Math.min(width / 2 - 1.001, Math.max(0, (tv * width) / 2 - 0.5));
        const sx = Math.floor(u),
          sy = Math.floor(py),
          fx = u - sx,
          fy = py - sy;
        const n = 4 * (sy * width + ((sx + width) % width)),
          m = 4 * (sy * width + ((sx + 1) % width)),
          stride = width * 4;
        let blend = !obj;
        if ((wall || (floor && detailed)) && score[i] > 0) {
          const diff =
            Math.abs(source[n] - rgba[i * 4]) +
            Math.abs(source[n + 1] - rgba[i * 4 + 1]) +
            Math.abs(source[n + 2] - rgba[i * 4 + 2]);
          if (diff > (floor ? 68 : 85)) {
            if (q <= score[i]) continue;
            blend = false;
          }
        }
        for (let ch = 0; ch < 3; ch++) {
          const value =
            (source[n + ch] * (1 - fx) + source[m + ch] * fx) * (1 - fy) +
            (source[n + stride + ch] * (1 - fx) + source[m + stride + ch] * fx) * fy;
          rgba[i * 4 + ch] = blend ? (score[i] * rgba[i * 4 + ch] + q * value) / (score[i] + q) : value;
        }
        score[i] = blend ? score[i] + q : q;
      }
    }
  }
}

// Complete only unavailable texels using a pyramid within this UV island.
// Neither room boundaries nor the edge of a photo wrap into another face.
function finishPatch(p: Patch) {
  const b = p.block,
    w = p.sw,
    h = p.sh,
    n = w * h;
  const colour = b?.[7] ?? 0xbda989;
  // Some thin supports project beyond their footprint because of parallax.
  // Mask their immediate underside before filling the unobserved floor.
  if (detailed && !grid && p.horizontal && !b) {
    for (const part of blocks) {
      const [x, z, x1, z1, y, base] = part;
      if (base < 0.29 || y - base > 0.18 || Math.min(x1 - x, z1 - z) < 0.28) continue;
      const margin = Math.max(0.15, Math.min(0.43, base * 0.63));
      const i0 = Math.max(0, Math.floor((w * (x - p.x - margin)) / p.w)),
        i1 = Math.min(w, Math.ceil((w * (x1 - p.x + margin)) / p.w));
      for (
        let j = Math.max(0, Math.floor((h * (z - p.z - margin)) / p.h));
        j < Math.min(h, ((z1 - p.z + margin) * h) / p.h);
        j++
      ) {
        const k = (j + p.py) * size + p.px;
        score.fill(0, k + i0, k + i1);
      }
    }
  }
  const layers: { w: number; h: number; rgb: Uint8ClampedArray }[] = [];
  let rgb: Uint8ClampedArray = new Uint8ClampedArray(n * 4);
  let count = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (p.py + y) * size + p.px + x;
      if (!score[i]) continue;
      const j = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) rgb[j + ch] = rgba[i * 4 + ch];
      rgb[j + 3] = 255;
      count++;
    }
  if (count > 0 && count < n) {
    let rw = w,
      rh = h;
    while (rw > 1 || rh > 1) {
      layers.push({ w: rw, h: rh, rgb });
      const cw = Math.ceil(rw / 2),
        ch = Math.ceil(rh / 2);
      const small = new Uint8ClampedArray(cw * ch * 4);
      for (let y = 0; y < ch; y++)
        for (let x = 0; x < cw; x++) {
          let r = 0,
            g = 0,
            b = 0,
            hits = 0;
          for (let v = y * 2; v < Math.min(y * 2 + 2, rh); v++)
            for (let u = x * 2; u < Math.min(x * 2 + 2, rw); u++) {
              const i = (v * rw + u) * 4;
              if (rgb[i + 3]) {
                hits++;
                r += rgb[i];
                g += rgb[i + 1];
                b += rgb[i + 2];
              }
            }
          if (hits) {
            const i = (y * cw + x) * 4;
            small[i] = r / hits;
            small[i + 1] = g / hits;
            small[i + 2] = b / hits;
            small[i + 3] = 255;
          }
        }
      rgb = small;
      rw = cw;
      rh = ch;
    }
    for (const l of layers.reverse()) {
      for (let y = 0; y < l.h; y++)
        for (let x = 0; x < l.w; x++) {
          const j = (y * l.w + x) * 4;
          if (l.rgb[j + 3]) continue;
          const u = x / 2 - 0.25,
            v = y / 2 - 0.25,
            ix = Math.floor(u),
            iy = Math.floor(v);
          for (let channel = 0; channel < 3; channel++) {
            let val = 0;
            for (let py = iy; py <= iy + 1; py++)
              for (let px = ix; px <= ix + 1; px++) {
                const off = (Math.min(rh - 1, Math.max(0, py)) * rw + Math.min(rw - 1, Math.max(0, px))) * 4;
                val += rgb[off + channel] * (1 - Math.abs(px - u)) * (1 - Math.abs(py - v));
              }
            l.rgb[j + channel] = val;
          }
        }
      rw = l.w;
      rh = l.h;
      rgb = l.rgb;
    }
  }
  // Use texture from a visible floor patch to break up flat colour in
  // parts of the floor that are occluded from every camera. Transfer only
  // fine luminance variation, not objects or the colour of another plane.
  if (detailed && p.horizontal && !b && !grid) {
    const step = Math.max(12, Math.round((0.53 * w) / p.w));
    let quality = 0,
      seed = 0;
    for (let j = step; j < h - step - 3; j += step)
      for (let i = step; i < w - step - 3; i += step) {
        let n = 0,
          s = 0,
          t = 0,
          weight = 0;
        for (let y = j; y < j + step; y += 3)
          for (let x = i; x < i + step; x += 3) {
            const id = (p.py + y) * size + p.px + x;
            if (score[id] > 0.016) {
              const lum = rgb[(y * w + x) * 4 + 1];
              s += lum;
              t += lum * lum;
              n++;
              weight += score[id];
            }
          }
        if (n < (0.86 * step * step) / 9) continue;
        const dev = Math.sqrt(Math.max(0, t / n - (s / n) ** 2));
        const q = weight / (1 + 0.06 * Math.abs(dev - 10));
        if (q > quality) {
          quality = q;
          seed = j * w + i;
        }
      }
    if (quality) {
      const sample = (i: number) => rgb[i * 4 + 1];
      const idx = (a: number) => Math.min(a % (2 * step), 2 * step - 1 - (a % (2 * step)));
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++) {
          const off = (p.py + j) * size + p.px + i;
          if (score[off]) continue;
          const source = seed + idx(j) * w + idx(i);
          const detail =
            sample(source) -
            0.25 *
              (sample(source - 2) + sample(source + 2) + sample(source - 2 * w) + sample(source + 2 * w));
          for (let k = 0; k < 3; k++) rgb[4 * (j * w + i) + k] += Math.max(-10, Math.min(10, detail));
        }
    }
  }
  // Contact shading anchors the reconstructed volumes to the support plane.
  const adjacent = p.horizontal
    ? blocks.filter(o => o !== b && o[5] >= p.y - 0.036 && o[5] - p.y < 0.24)
    : [];
  const ambient = vol && p.horizontal && !b ? contactShadow(vol) : undefined;
  // A one-pixel gutter would bleed at oblique angles and on mobile mipmaps.
  for (let y = -3; y < h + 3; y++)
    for (let x = -3; x < w + 3; x++) {
      const u = Math.min(w - 1, Math.max(0, x)),
        v = Math.min(h - 1, Math.max(0, y));
      const j = (v * w + u) * 4,
        i = ((p.py + y) * size + p.px + x) * 4;
      let fade = b ? (p.horizontal ? 1 : 0.81 + (0.16 * v) / h) : 1;
      if (b && b[6] > 0) {
        const radius = Math.min(b[6], (b[2] - b[0]) * 0.5, (b[3] - b[1]) * 0.5, (b[4] - b[5]) * 0.5);
        const du = Math.min((u + 0.5) / w, 1 - (u + 0.5) / w) * p.w,
          dv = Math.min((v + 0.5) / h, 1 - (v + 0.5) / h) * p.h;
        fade *= 1 - (p.horizontal ? 0.096 : 0.058) * Math.max(0, 1 - Math.min(du, dv) / radius);
      }
      if (adjacent.length) {
        const x0 = p.x + ((u + 0.5) * p.w) / w,
          z0 = p.z + ((v + 0.5) * p.h) / h;
        let ao = 0;
        for (const o of adjacent) {
          const dx = Math.max(o[0] - x0, 0, x0 - o[2]),
            dz = Math.max(o[1] - z0, 0, z0 - o[3]);
          const d = dx * dx + dz * dz;
          if (d < 0.05)
            ao = Math.max(ao, ((1 - d / 0.05) * 0.25) / (1 + 140 * d + 4 * Math.max(o[5] - p.y, 0)));
        }
        fade *= 1 - ao;
        if (detailed && !b) {
          let shade = 0;
          for (const o of blocks) {
            const dx = Math.max(o[0] - x0, 0, x0 - o[2]),
              dz = Math.max(o[1] - z0, 0, z0 - o[3]);
            const d = dx * dx + dz * dz;
            if (d > 0.24) continue;
            shade = Math.max(shade, 0.29 / (1 + d * 33) / (1 + o[5] * 1.3));
          }
          fade *= 1 - shade;
        }
      }
      if (detailed && b) {
        const du = Math.min((u + 0.5) / w, 1 - (u + 0.5) / w) * p.w,
          dv = Math.min((v + 0.5) / h, 1 - (v + 0.5) / h) * p.h;
        const rim = Math.max(0, 1 - Math.min(du, dv) / 0.035);
        fade *= p.horizontal
          ? 1 - 0.055 * rim
          : 0.91 + 0.092 * p.ux - 0.038 * p.uz + (0.075 * v) / h - 0.035 * rim;
      }
      if (ambient && vol) {
        const a = ((u + 0.5) / w) * (vol.w - 1);
        const b = ((v + 0.5) / h) * (vol.h - 1);
        const t = Math.floor(a) + vol.w * Math.floor(b),
          fx = a % 1,
          fz = b % 1;
        const row = (k: number) => ambient[k] * (1 - fx) + ambient[k + 1] * fx;
        fade *= 1 - ((1 - fz) * row(t) + fz * row(t + vol.w));
      }
      if (grid && p.horizontal) {
        const s = (u + 0.5) / w,
          t = (v + 0.5) / h;
        const z = heightAt(s, t);
        const a = heightAt(s - 0.095 / p.w, t),
          b = heightAt(s + 0.095 / p.w, t),
          c = heightAt(s, t - 0.095 / p.h),
          d = heightAt(s, t + 0.095 / p.h);
        const occlusion = Math.min(
          0.28,
          0.155 * (Math.max(0, a - z) + Math.max(0, b - z) + Math.max(0, c - z) + Math.max(0, d - z)),
        );
        fade *= 1 - occlusion - 0.125 * Math.min(1, Math.hypot(a - b, c - d) * 2);
      }
      if (detailed && !b && !p.horizontal) fade *= 1 - 0.125 * Math.exp((-v * 16) / h);
      let mix = b ? (!count || !rgb[j + 3] ? 0 : b[7] === 0 ? 1 : 0.92) : count ? 1 : 0;
      // A calibrated neutral colour is also a prior along partially hidden
      // edges. Reject large outliers due to small pose / silhouette errors.
      if (b && b[7]) {
        const err = Math.max(
          Math.abs((colour >> 16) - rgb[j]),
          Math.abs(((colour >> 8) & 255) - rgb[j + 1]),
          Math.abs((colour & 255) - rgb[j + 2]),
        );
        mix *= Math.min(1, Math.max(0, (114 - err) / 55));
        if ((automatic || detailed) && b[5] > 0) {
          // Suppress false side colours around occlusion boundaries.
          mix *= Math.min(1, Math.max(0, (82 - err) / 40));
        }
      }
      if (detailed && b && b[7] && p.horizontal && b[5] > 0.25 && Math.min(p.w, p.h) > 0.42) mix *= 0.6;
      for (let k = 0; k < 3; k++) {
        const base = (colour >> ((2 - k) * 8)) & 255;
        rgba[i + k] = (base * (1 - mix) + rgb[j + k] * mix) * fade;
      }
      rgba[i + 3] = 255;
    }
}
// Surfaces measured in front of a wall share its cutaway. This keeps
// unobserved rear faces out of the open side of the dollhouse.
function wallTiles(s: Skin, v: Volume) {
  if (!v.returns?.length) return;
  const pairs: [number, number][] = [];
  for (const item of v.returns) {
    const [x, z] = room.walls[item.wall],
      [u, t] = room.walls[(item.wall + 1) % room.walls.length];
    const l = Math.hypot(u - x, t - z),
      tx = (u - x) / l,
      tz = (t - z) / l;
    for (const [i, tile] of s.tiles.entries()) {
      const [a, , b] = s.mesh.xyz[s.mesh.faces[tile.faces[0]].idx[0]];
      const offset = tx * (a - x) + tz * (b - z),
        depth = tx * (b - z) - tz * (a - x);
      if (
        offset >= item.left - v.dy * 0.65 &&
        offset <= item.right + v.dy * 0.65 &&
        depth >= -0.01 &&
        depth <= item.deep + v.dy * 0.65
      )
        pairs.push([i, item.wall]);
    }
  }
  return pairs.length ? pairs : undefined;
}

self.onmessage = (event: MessageEvent<Input>) => {
  try {
    const data = event.data;
    if (data.type === "begin") {
      size = data.size;
      automatic = data.automatic;
      blocks = data.blocks;
      room = data.room;
      vol = undefined;
      skin = undefined;
      encoded = undefined;
      if (data.volume) {
        const mesh = extract(data.volume);
        if (mesh && mesh.faces.length <= 24500) {
          try {
            const packed = encode(mesh, data.volume);
            const decoded = decode(room, packed);
            decoded.normals = mesh.normals;
            skin = unwrap(room, decoded, size);
            vol = data.volume;
            encoded = packed;
          } catch {
            skin = undefined;
          }
        }
      }
      grid = skin ? undefined : data.relief;
      detailed = !!skin || !!grid || data.refineSurfaces === true;
      elevation = grid ? atob(grid.data) : "";
      planes = skin?.planes ?? chart(room, blocks, size);
      rgba = new Uint8ClampedArray(size * size * 4);
      score = new Float32Array(size * size);
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    } else if (data.type === "photo") project(data.camera, data.width, data.pixels, data.range);
    else {
      for (const p of planes) finishPatch(p);
      if (skin) complete(skin, rgba, score, size, vol);
      (self as unknown as Worker).postMessage(
        { pixels: rgba, mesh: encoded, wallTiles: skin && vol ? wallTiles(skin, vol) : undefined },
        [rgba.buffer],
      );
      skin = undefined;
      vol = undefined;
      return;
    }
    self.postMessage({ ok: true });
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : "Dështoi përpunimi i sipërfaqes." });
  }
};

// Project the occupied volume onto the floor at two spatial scales.
// Bilinear interpolation avoids integer-grid stair steps in the shadow.
function contactShadow(v: Volume) {
  const { w, h, ny, dx, dy, dz, field } = v;
  const area = w * h,
    a = new Float32Array(area),
    b = new Float32Array(area);
  for (let i = 0; i < area; i++)
    for (let j = 1; j < ny - 1; j++) {
      if (field[i + area * j] <= 0) continue;
      const height = (j - 0.5) * dy;
      a[i] = 1 / (1 + height * 4.4);
      b[i] = 1 / (1 + height * 1.4);
      break;
    }
  // A wall attachment leaves the scene when viewed from outside.
  // Keep the floor below it neutral in that view.
  for (const item of v.returns ?? []) {
    const [x, z] = room.walls[item.wall],
      [u, t] = room.walls[(item.wall + 1) % room.walls.length];
    const len = Math.hypot(u - x, t - z),
      tx = (u - x) / len,
      tz = (t - z) / len;
    for (let i = 0; i < area; i++) {
      const offsetX = v.x0 + (i % w) * dx - x,
        offsetZ = v.z0 + Math.floor(i / w) * dz - z;
      const q = offsetX * tx + offsetZ * tz,
        r = offsetZ * tx - offsetX * tz;
      if (r >= 0 && r < item.deep + dy && q >= item.left - dy && q <= item.right + dy) {
        a[i] *= 0.21;
        b[i] *= 0.36;
      }
    }
  }
  const blur = (src: Float32Array, sigma: number, axis: number, step: number) => {
    const out = new Float32Array(area);
    const radius = Math.ceil((2.6 * sigma) / step);
    const kernel = Float32Array.from({ length: radius + 1 }, (_, i) =>
      Math.exp(-0.5 * ((i * step) / sigma) ** 2),
    );
    for (let p = 0; p < area; p++) {
      const i = axis === 1 ? p % w : Math.floor(p / w),
        s = axis === 1 ? w : h;
      let sum = 0,
        n = 0;
      for (let q = Math.max(-i, -radius); q <= Math.min(s - i - 1, radius); q++) {
        const weight = kernel[Math.abs(q)];
        sum += weight * src[p + q * axis];
        n += weight;
      }
      out[p] = sum / n;
    }
    return out;
  };
  const near = blur(blur(a, 0.081, 1, dx), 0.081, w, dz),
    far = blur(blur(b, 0.235, 1, dx), 0.235, w, dz);
  for (let i = 0; i < area; i++) a[i] = 0.44 * near[i] + 0.35 * far[i];
  return a;
}
