// Bake visible texels from registered panoramas into a single light-weight
// material per room. Nothing from this worker runs in the public panorama.
import { chart, surfacePoint, type Block, type Patch } from "./atlas";
import { wallDistance, TAU, type Camera, type Space } from "./geometry";

type Input =
  | { type: "begin"; room: Space; blocks: Block[]; size: number; automatic: boolean }
  | { type: "photo"; camera: Camera; width: number; pixels: Uint8ClampedArray }
  | { type: "finish" };
let size = 0,
  automatic = false,
  room: Space,
  planes: Patch[],
  blocks: Block[],
  rgba: Uint8ClampedArray,
  score: Float32Array;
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
function project(c: Camera, width: number, source: Uint8ClampedArray) {
  const horizon = size >= 1280 ? 1024 : 640,
    half = horizon / 2;
  const { depth, owners } = visibility(c, horizon);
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
        const { x, y, z } = surfacePoint(p, (k + 0.5) / p.sw, v);
        const dx = x - c.x,
          dy = y - c.y,
          dz = z - c.z;
        const r2 = dx * dx + dz * dz,
          r = Math.sqrt(r2);
        if (r < 0.09 && p.horizontal && !obj) continue;
        const i = (j + p.py) * size + k + p.px;
        const floor = !obj && p.horizontal;
        const quality = (ratio * facing) / (0.24 + r2 + dy * dy) + (1 - ratio) * rank;
        // A whole vertical column shares the same view preference. Picking a
        // different camera at eye level would cut circular seams in the wall.
        const wall = !floor && !obj;
        const q = floor
          ? Math.min(1, (r - 0.09) / 0.58) * quality ** 3
          : wall
            ? (facing / (0.36 + r2)) ** 3
            : quality;
        if (obj && q <= score[i]) continue;
        const a = Math.atan2(dx, -dz) / TAU + 0.5,
          t = 0.5 - Math.atan2(dy, r) / pi;
        const d = (Math.floor(a * horizon) % horizon) * half + Math.min(half - 1, Math.floor(t * half));
        if ((!own || owners[d] !== own) && depth[d] + 0.025 + r * 0.018 < r) continue;
        if (!obj && owners[d] && depth[d] + 0.005 < r) continue;
        if (
          !obj &&
          ((owners[d + 2] && depth[d + 2] + 0.05 < r) || (owners[d - 2] && depth[d - 2] + 0.05 < r))
        )
          continue;
        // Dilate the occluder on the receiving plane only. Small pose
        // residuals otherwise duplicate highlights on the wall or floor.
        if (automatic && !obj && blocks.length) {
          const margin = floor ? 0.11 : 0.08;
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
        if (wall && score[i] > 0) {
          const diff =
            Math.abs(source[n] - rgba[i * 4]) +
            Math.abs(source[n + 1] - rgba[i * 4 + 1]) +
            Math.abs(source[n + 2] - rgba[i * 4 + 2]);
          if (diff > 125) {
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
  // Contact shading anchors the reconstructed volumes to the support plane.
  const adjacent = p.horizontal
    ? blocks.filter(o => o !== b && o[5] >= p.y - 0.036 && o[5] - p.y < 0.24)
    : [];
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
      }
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
        if (automatic && b[5] > 0) {
          // Suppress false side colours around occlusion boundaries.
          mix *= Math.min(1, Math.max(0, (82 - err) / 40));
        }
      }
      for (let k = 0; k < 3; k++) {
        const base = (colour >> ((2 - k) * 8)) & 255;
        rgba[i + k] = (base * (1 - mix) + rgb[j + k] * mix) * fade;
      }
      rgba[i + 3] = 255;
    }
}
self.onmessage = (event: MessageEvent<Input>) => {
  try {
    const data = event.data;
    if (data.type === "begin") {
      size = data.size;
      automatic = data.automatic;
      blocks = data.blocks;
      room = data.room;
      planes = chart(room, blocks, size);
      rgba = new Uint8ClampedArray(size * size * 4);
      score = new Float32Array(size * size);
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    } else if (data.type === "photo") project(data.camera, data.width, data.pixels);
    else {
      for (const p of planes) finishPatch(p);
      (self as unknown as Worker).postMessage({ pixels: rgba }, [rgba.buffer]);
      return;
    }
    self.postMessage({ ok: true });
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : "Dështoi përpunimi i sipërfaqes." });
  }
};
