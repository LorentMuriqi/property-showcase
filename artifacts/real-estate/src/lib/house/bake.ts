// Runs in the admin worker. Keep metric surfaces separate from observation
// pixels. Never join foreground samples across a jump in depth.
import { clamp, covers, roomDepth, TAU, type Depth, type Space, type Camera } from "./geometry";
import { bounds, chart, type Solid, type Atlas, type Patch } from "./atlas";
import type { Frame } from "./vision";

export type Shot = { id: number; camera: Camera; depth: Depth; rgb?: Uint8Array };
const quantile = (a: number[], f: number) => a.sort((x, y) => x - y)[Math.floor((a.length - 1) * f)];

// Find broad horizontal components supported by distinct viewpoints.
// No semantic furniture templates. Thin, irregular and single-view
// observations stay in the photograph, not in the geometry.
function surfaces(room: Space, shots: Shot[]): Solid[] {
  if (shots.length < 2) return [];
  const { left, top, right, bottom } = bounds(room);
  const step = Math.max(0.075, (right - left) / 132, (bottom - top) / 132);
  const nx = Math.ceil((right - left) / step),
    nz = Math.ceil((bottom - top) / step);
  const count = nx * nz,
    levels = 11;
  const unique: Shot[] = [];
  for (const s of shots) {
    if (s.rgb && !unique.some(t => Math.hypot(s.camera.x - t.camera.x, s.camera.z - t.camera.z) < 0.22))
      unique.push(s);
  }
  const grid = unique.map(s => ({ ...s, reference: roomDepth({ ...room, camera: s.camera }, 256) }));
  if (grid.length < 2) return [];
  const y = new Uint8Array(count),
    luma = new Float32Array(count),
    warm = new Float32Array(count);
  const green = new Float32Array(count);
  // Plane sweep between 30 cm and 110 cm. For each cell and trial
  // elevation, project back to independent views. Require agreement on
  // both the observed height and colour. Suppress the solved floor plane.
  const values = grid.map(() => ({ a: 0, b: 0, c: 0, w: 0, agree: false }));
  for (let i = 0; i < count; i++) {
    const x = left + ((i % nx) + 0.5) * step,
      z = top + (Math.floor(i / nx) + 0.5) * step;
    if (!covers(room.walls, x, z)) continue;
    let best = 0;
    const refs = grid
      .map(s => {
        const c = s.camera,
          dx = x - c.x,
          dz = z - c.z,
          len = Math.hypot(dx, dz);
        return { s, len, u: Math.floor(256 * wrapped(0.5 + (Math.atan2(dx, -dz) - c.offset) / TAU)) };
      })
      .filter(s => s.len < 5 && s.len > 0.15)
      .sort((a, b) => a.len - b.len)
      .slice(0, 8);
    if (refs.length < 2) continue;
    for (let k = 1; k < levels - 1; k++) {
      const height = 0.2 + 0.1 * k;
      let num = 0;
      for (const { s, len, u } of refs) {
        const h = s.camera.y - height,
          r = Math.hypot(len, h);
        const v = Math.min(127, Math.floor(128 * (0.5 + Math.atan2(h, len) / Math.PI))),
          j = v * 256 + u;
        const diff = (1 - s.depth.meters[j] / r) * h;
        const rgb = s.rgb!,
          t = values[num++];
        t.a = rgb[3 * j];
        t.b = rgb[3 * j + 1];
        t.c = rgb[3 * j + 2];
        t.agree = Math.abs(diff) < 0.18 && s.depth.meters[j] + 0.14 < s.reference.meters[j];
        t.w = (0.32 + 0.68 / (1 + (diff / 0.19) ** 2)) / (0.85 + len * 0.48);
      }
      let sum = 0,
        n = 0;
      for (let q = 0; q < num; q++) {
        sum += values[q].w;
        if (values[q].agree) n++;
      }
      if (n < 2) continue;
      for (let q = 0; q < num; q++) {
        const a = values[q];
        if (!a.agree) continue;
        let score = 0,
          n = 0;
        for (let j = 0; j < num; j++) {
          const b = values[j],
            delta = Math.abs(a.a - b.a) + Math.abs(a.b - b.b) + Math.abs(a.c - b.c);
          score += b.w / (1 + (delta / 120) ** 2);
          if (delta < 132 && b.agree) n++;
        }
        if (n < 2 || score < 0.63 * sum || score <= best) continue;
        best = score;
        y[i] = k;
        luma[i] = a.a;
        green[i] = a.b;
        warm[i] = a.c;
      }
    }
  }
  const similar = (i: number, j: number) =>
    Math.abs(y[i] - y[j]) <= 2 &&
    Math.abs(luma[i] - luma[j]) + Math.abs(green[i] - green[j]) + Math.abs(warm[i] - warm[j]) < 153;
  const core = new Uint8Array(count);
  for (let i = nx + 1; i < count - nx - 1; i++)
    if (y[i]) {
      let n = 0;
      for (let a = -1; a <= 1; a++)
        for (let b = -1; b <= 1; b++) {
          const j = i + a + b * nx;
          if (y[j] && similar(i, j)) n++;
        }
      if (n >= 6) core[i] = 1;
    }
  const blocks: Solid[] = [];
  const used = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (used[i] || !core[i]) continue;
    used[i] = 1;
    const part = [i];
    for (let t = 0; t < part.length; t++) {
      const q = part[t];
      for (const j of [q - 1, q + 1, q - nx, q + nx]) {
        if (
          !core[j] ||
          used[j] ||
          Math.abs((j % nx) - (q % nx)) > 1 ||
          !similar(q, j) ||
          Math.abs(y[j] - y[i]) > 3
        )
          continue;
        used[j] = 1;
        part.push(j);
      }
    }
    fit(part, true);
  }
  function fit(part: number[], maySplit: boolean) {
    if (part.length * step * step < 0.37) return;
    // Adjacent objects at similar elevations can touch along a narrow
    // strip. Split only at a supported valley between two broad regions.
    if (maySplit)
      for (const alongX of [true, false]) {
        const axis = (i: number) => (alongX ? i % nx : Math.floor(i / nx));
        const hist = new Uint16Array(alongX ? nx : nz);
        for (const p of part) hist[axis(p)]++;
        const median = quantile(
          Array.from(hist).filter(n => n > 0),
          0.6,
        );
        const margin = Math.ceil(0.55 / step);
        for (let k = margin; k < hist.length - margin; k++) {
          if (hist[k] > 0.59 * median || hist[k - 1] < median * 0.72 || hist[k + 1] < median * 0.72) continue;
          if (Math.min(hist[k - margin], hist[k + margin]) < median * 0.67) continue;
          const a = part.filter(p => axis(p) < k - 1),
            b = part.filter(p => axis(p) > k + 1);
          if (Math.min(a.length, b.length) * step * step < 0.52) continue;
          fit(a, false);
          fit(b, false);
          return;
        }
      }
    const xs = part.map(t => left + ((t % nx) + 0.5) * step),
      zs = part.map(t => top + (Math.floor(t / nx) + 0.5) * step);
    const l = Math.max(left + 0.01, quantile(xs, 0.05) - step * 0.55),
      r = Math.min(right - 0.01, quantile(xs, 0.95) + step * 0.55),
      t = Math.max(top + 0.01, quantile(zs, 0.05) - step * 0.55),
      b = Math.min(bottom - 0.01, quantile(zs, 0.95) + step * 0.55);
    const height =
      quantile(
        part.map(t => y[t]),
        0.65,
      ) *
        0.1 +
      0.2;
    if (height >= 1.09 || height < 0.34) return;
    if (Math.min(r - l, b - t) < 0.35 || (r - l) * (b - t) > part.length * step * step * 2.22) return;
    if (
      ![
        [l, t],
        [l, b],
        [r, t],
        [r, b],
      ].every(([x, z]) => covers(room.walls, x, z))
    )
      return;
    if (room.walls.some(([x, z]) => x > l && x < r && z > t && z < b)) return;
    if (shots.some(({ camera: c }) => c.x > l - 0.07 && c.x < r + 0.07 && c.z > t - 0.07 && c.z < b + 0.07))
      return;
    if (blocks.some(([x, z, u, v]) => l < u && r > x && t < v && b > z)) return;
    blocks.push([l, t, r, b, height]);
  }
  return blocks.sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1])).slice(0, 10);
}

function wrapped(u: number) {
  return u - Math.floor(u);
}
// Each patch has continuous UVs with a gutter. Select sources at a lower
// frequency than colour samples, to avoid a mosaic of mismatched pixels.
export function painter(room: Space, shots: Shot[], size: number) {
  const blocks = surfaces(room, shots),
    patches = chart(room, blocks, size);
  const out = new Uint8ClampedArray(size * size * 4);
  const weight = new Float32Array(size * size);
  const colour = new Float32Array(size * size * 3);
  const observed = new Set<number>();
  function visibility({ camera: c, depth: d }: Shot) {
    const wall = roomDepth({ ...room, camera: c }, 256);
    // Detect obstructed surfaces without letting a noisy depth sample cut holes.
    const mask = new Float32Array(256 * 128);
    for (let i = 0; i < mask.length; i++) {
      const z = d.meters[i];
      mask[i] = z + 0.15 < wall.meters[i] ? z : 0;
    }
    return { c, mask, wall };
  }
  function draw(frame: Frame) {
    const n = shots.findIndex(t => t.id === frame.id);
    if (n < 0 || observed.has(frame.id)) return;
    const { c, mask, wall } = visibility(shots[n]),
      { pixels, width: w } = frame,
      h = w / 2;
    observed.add(frame.id);
    for (const r of patches) {
      const face = r.horizontal ? c.y - r.y : (c.z - r.z) * r.ux - (c.x - r.x) * r.uz;
      if (face < 0.015) continue;
      const nearX = (c.x - r.x) * r.ux + (c.z - r.z) * r.uz;
      const centre = Math.hypot(face, nearX - r.w / 2, r.horizontal ? c.z - r.z - r.h / 2 : c.y - r.h / 2);
      const stable = clamp(face / centre, 0.05, 1);
      const gain = r.object ? stable ** 3 : stable ** 0.5;
      for (let y = 0; y < r.sh; y++) {
        const v = (r.h * (y + 0.5)) / r.sh;
        const dy = r.y + (r.horizontal ? 0 : v) - c.y;
        for (let x = 0; x < r.sw; x++) {
          const u = (r.w * (x + 0.5)) / r.sw;
          const dx = r.x + u * r.ux - c.x,
            dz = r.z + u * r.uz + (r.horizontal ? v : 0) - c.z;
          const len = Math.sqrt(dx * dx + dz * dz);
          if (len < 0.115) continue;
          const range = Math.sqrt(len * len + dy * dy);
          const a = wrapped(0.5 + (Math.atan2(dx, -dz) - c.offset) / TAU);
          const b = 0.5 - Math.atan2(dy, len) / Math.PI;
          const m = Math.floor(b * 128) * 256 + Math.floor(a * 256);
          if (wall.meters[m] + 0.12 + 0.05 * range < range) continue;
          // A foreground object must not be printed a second time onto the
          // supporting floor / wall. Clip the optical ray to each measured box.
          if (!r.object && c.y + dy < 1.12) {
            let hidden = false;
            for (const [l, t, right, bottom, height] of blocks) {
              if (c.y + dy >= height || dy >= 0) continue;
              const ax = (l - c.x) / dx,
                bx = (right - c.x) / dx,
                az = (t - c.z) / dz,
                bz = (bottom - c.z) / dz;
              const lo = Math.max(Math.min(ax, bx), Math.min(az, bz), (height - c.y) / dy);
              if (lo < Math.min(1, Math.max(ax, bx), Math.max(az, bz))) {
                hidden = true;
                break;
              }
            }
            if (hidden) continue;
          }
          const hit = mask[m];
          // Incidence angle, footprint, and depth visibility. Strongly favour
          // the best view. Limit blending to a narrow crossover at seams.
          let q = (gain * (face / range) ** 2) / (0.28 + range * range);
          if (hit && range - hit > 0.11 + 0.04 * range) q *= r.object ? 0.16 : 0.32;
          if (r.horizontal && len < 0.36) q *= 0.15;
          if (r.object && hit && Math.abs(hit - range) < 0.15 + 0.06 * range) q *= 2;
          const i = (y + r.py) * size + r.px + x;
          const score = r.object ? q * q * q : q * q;
          if (score < weight[i] * 0.005) continue;
          const ix = a * w - 0.5,
            iy = clamp(b * h - 0.5, 0, h - 1.001);
          const sx = Math.floor(ix),
            sy = Math.floor(iy),
            fx = ix - sx,
            fy = iy - sy;
          const j = 4 * (sy * w + ((sx + w) % w)),
            k = 4 * (sy * w + ((sx + 1) % w));
          const scale = score / (score + weight[i]);
          for (let channel = 0; channel < 3; channel++) {
            const l = j + channel,
              p = k + channel;
            const value =
              (pixels[l] * (1 - fx) + pixels[p] * fx) * (1 - fy) +
              (pixels[l + 4 * w] * (1 - fx) + pixels[p + 4 * w] * fx) * fy;
            colour[3 * i + channel] += scale * (value - colour[3 * i + channel]);
          }
          weight[i] += score;
        }
      }
    }
  }
  function seal(r: Patch) {
    const sw = r.sw,
      sh = r.sh;
    let red = 0,
      green = 0,
      blue = 0,
      total = 0;
    const queue = new Uint32Array(sw * sh);
    let filled = 0;
    for (let y = 0; y < sh; y++)
      for (let x = 0; x < sw; x++) {
        const i = (y + r.py) * size + x + r.px;
        if (weight[i]) {
          red += colour[3 * i];
          green += colour[3 * i + 1];
          blue += colour[3 * i + 2];
          total++;
          queue[filled++] = y * sw + x;
        }
      }
    // Fill unseen back faces with a neutral material. Small blind spots
    // are extended within their plane only, never across a wall corner.
    if (total) {
      red /= total;
      green /= total;
      blue /= total;
    } else {
      red = r.object ? 157 : 203;
      green = r.object ? 145 : 195;
      blue = r.object ? 135 : 183;
    }
    const avg = [red, green, blue];
    for (let t = 0; t < filled; t++) {
      const pos = queue[t],
        x = pos % sw,
        y = Math.floor(pos / sw),
        a = (r.py + y) * size + x + r.px;
      for (const other of [pos - 1, pos + 1, pos - sw, pos + sw]) {
        if (other < 0 || other >= sw * sh || Math.abs((other % sw) - x) > 1) continue;
        const b = (r.py + Math.floor(other / sw)) * size + (other % sw) + r.px;
        if (weight[b]) continue;
        for (let j = 0; j < 3; j++) colour[3 * b + j] = 0.89 * colour[3 * a + j] + 0.11 * avg[j];
        weight[b] = 1;
        queue[filled++] = other;
      }
    }
    for (let y = -3; y < sh + 3; y++)
      for (let x = -3; x < sw + 3; x++) {
        const i = (r.py + clamp(y, 0, sh - 1)) * size + r.px + clamp(x, 0, sw - 1);
        const index = ((y + r.py) * size + (x + r.px)) * 4;
        const edge = r.horizontal ? 1 : 0.84 + 0.16 * clamp(((y / sh) * r.h) / 0.18, 0, 1);
        for (let j = 0; j < 3; j++) out[index + j] = edge * (weight[i] ? colour[i * 3 + j] : avg[j]);
        out[index + 3] = 255;
      }
  }
  async function finish(): Promise<Atlas> {
    if (!observed.size || observed.size !== shots.length) throw Error("Nuk ka panorama të pozicionuara.");
    for (const r of patches) seal(r);
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("Përdor një shfletues me OffscreenCanvas.");
    ctx.putImageData(new ImageData(out, size, size), 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.87 });
    if (blob.type !== "image/webp")
      throw Error("Ky shfletues nuk mund të krijojë tekstura WebP. Provo në Chrome.");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let data = "";
    for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { v: 1, size, blocks, image: btoa(data), views: observed.size };
  }
  return { draw, finish };
}
