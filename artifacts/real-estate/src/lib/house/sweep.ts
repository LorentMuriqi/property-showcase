import { tryLocalStereo, type StereoBackend, type StereoView as Image } from "./localStereo";
import { W, H, type Shot } from "./field";
import { TAU, clamp, wallDistance, type Space } from "./geometry";
import type { Frame } from "./vision";

// Bounded working set. Every luminance sample is centred on a depth ray.
export function luminance(frame: Frame) {
  const raw = frame.pixels,
    scale = frame.width / W,
    light = new Uint8Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const k = (Math.floor((x + 0.5) * scale) + Math.floor((y + 0.5) * scale) * frame.width) * 4;
      const a = k - 4,
        b = k - frame.width * 4;
      light[y * W + x] =
        scale === 2
          ? (raw[k] +
              2 * raw[k + 1] +
              raw[k + 2] +
              raw[a] +
              2 * raw[a + 1] +
              raw[a + 2] +
              raw[b] +
              2 * raw[b + 1] +
              raw[b + 2] +
              raw[b - 4] +
              2 * raw[b - 3] +
              raw[b - 2]) >>
            4
          : (raw[k] + 2 * raw[k + 1] + raw[k + 2]) >> 2;
    }
  return light;
}
const rad = W / TAU;
const col = (a: number) => {
  const x = W * 0.5 + a * rad;
  return x - W * Math.floor(x / W);
};
function sample(g: Uint8Array, x: number, y: number) {
  const u = Math.floor(x),
    v = Math.floor(y),
    p = x - u,
    q = y - v;
  const l = (u + W) % W,
    r = l + 1 === W ? 0 : l + 1,
    i = v * W;
  return (g[i + l] * (1 - p) + g[i + r] * p) * (1 - q) + (g[i + W + l] * (1 - p) + g[i + W + r] * p) * q;
}

// Reproject the reference patch using the differential of a spherical
// camera. This compensates local shear and scale as the viewpoint moves.
// Near the poles and at grazing angles this warp is poorly constrained.
function zncc(
  patch: Float32Array,
  base: number,
  variance: number,
  g: Uint8Array,
  x: number,
  y: number,
  ux: number,
  uy: number,
  vx: number,
  vy: number,
) {
  if (y < 6 || y > H - 7 || Math.abs(ux) + Math.abs(uy) + Math.abs(vx) + Math.abs(vy) > 6) return -1;
  let a = 0,
    b = 0,
    dot = 0,
    k = 0;
  for (let i = -1; i <= 1; i++)
    for (let j = -1; j <= 1; j++) {
      const t = sample(g, x + j * ux + i * vx, y + j * uy + i * vy);
      a += t;
      b += t * t;
      dot += patch[k++] * t;
    }
  const v = b - (a * a) / 9;
  if (v < 75 || v > variance * 13 || v * 13 < variance) return -1;
  return (dot - (base * a) / 9) / Math.sqrt(v * variance) - Math.min(0.5, Math.abs(a - base) / 900);
}

function search(room: Space, t: Image, peers: Image[], stride = 1) {
  const best = new Float32Array(21),
    patch = new Float32Array(9);
  for (let i = 0; i < W; i += stride) {
    const a = (i + 0.5 - W / 2) / rad + t.c.offset,
      s = Math.sin(a),
      c = Math.cos(a);
    const limit = wallDistance(room.walls, t.c, a);
    for (let j = H / 2 - 7; j < Math.floor(H * 0.814); j++) {
      const k = i + j * W,
        prior = t.depth[k],
        e = (H / 2 - j - 0.5) / rad,
        sy = Math.sin(e),
        h = Math.cos(e);
      if (prior < 0.48 || prior > 6 || prior * h > limit + 0.19 || t.c.y + sy * prior < -0.09) continue;
      let sum = 0,
        sq = 0,
        b = 0;
      for (let v = j - 1; v <= j + 1; v++)
        for (let u = i - 1; u <= i + 1; u++) {
          const p = t.luma[v * W + ((u + W) % W)];
          patch[b++] = p;
          sum += p;
          sq += p * p;
        }
      const variance = sq - (sum * sum) / 9;
      if (variance < 115) continue;
      const step = Math.min(0.048, 0.017 * prior + 0.004);
      const dx = h * s,
        dz = -h * c;
      let high = 0,
        idx = -1;
      for (let q = 0; q < best.length; q++) {
        const d = prior + (q - 10) * step,
          dy = d * sy;
        best[q] = -1;
        if (d < 0.38 || t.c.y + dy < -0.06 || h * d > limit - 0.05) continue;
        const x = t.c.x + d * dx,
          z = t.c.z + d * dz;
        let first = -1,
          second = -1;
        for (const o of peers) {
          const X = x - o.c.x,
            Z = z - o.c.z,
            r2 = X * X + Z * Z,
            r = Math.sqrt(r2),
            d2 = r2 + dy * dy;
          if (r < 0.38 || d2 > 39) continue;
          const len = Math.sqrt(d2),
            alignment = (dx * X + dz * Z + sy * dy) / len;
          if (alignment > 0.989 || alignment < 0.45) continue;
          const u = col(Math.atan2(X, -Z) - o.c.offset),
            v = H / 2 - Math.atan2(dy, r) * rad;
          const other = o.depth[Math.floor(v) * W + Math.floor(u)];
          if (!other || Math.abs(len - other) > 0.16 + 0.145 * len) continue;
          const f = X * s - Z * c,
            g = X * c + Z * s;
          // Angular derivatives of the ray at fixed range.
          const ux = (d * h * f) / r2,
            uy = (d * h * dy * g) / (r * d2),
            vx = (-d * sy * g) / r2,
            vy = (d * (h * r + (dy * sy * f) / r)) / d2;
          const corr = zncc(patch, sum, variance, o.luma, u - 0.5, v - 0.5, ux, uy, vx, vy);
          if (corr < 0.36) continue;
          const score = corr - 0.042 * ((len - other) / (0.08 + 0.08 * len)) ** 2;
          if (score > first) {
            second = first;
            first = score;
          } else if (score > second) second = score;
        }
        const score = first + 0.21 * Math.max(0, second - 0.48) - 0.045 * ((q - 10) / 10) ** 2;
        best[q] = score;
        if (score > high) {
          high = score;
          idx = q;
        }
      }
      if (high < 0.75 || idx <= 0 || idx >= best.length - 1) continue;
      let rival = 0.4;
      for (let m = 0; m < best.length; m++) if (Math.abs(idx - m) > 2) rival = Math.max(rival, best[m]);
      if (high - rival < 0.038) continue;
      const l = best[idx - 1],
        r = best[idx + 1];
      const offset = clamp((0.5 * (r - l)) / Math.max(0.00001, 2 * high - l - r), -0.5, 0.5);
      t.pick[k] = prior + (idx + offset - 10) * step;
      t.support[k] = Math.min(1, (high - 0.62) * 3.5, (high - rival) * 6);
    }
  }
}
// Compare a dispersed sample of each result with the double-precision
// CPU implementation. A failed check discards the whole reference view.
function agrees(room: Space, view: Image, neighbours: Image[]) {
  const stride = 23;
  const ref = { ...view, pick: new Float32Array(W * H), support: new Float32Array(W * H) };
  search(room, ref, neighbours, stride);
  let hits = 0,
    errors = 0;
  for (let x = 0; x < W; x += stride)
    for (let p = x; p < W * H; p += W) {
      const d = ref.pick[p],
        g = view.pick[p];
      if (!d && !g) continue;
      hits++;
      if (
        !g ||
        !d ||
        Math.abs(d - g) > 0.012 + 0.003 * d ||
        Math.abs(view.support[p] - ref.support[p]) > 0.18
      )
        errors++;
    }
  return errors <= Math.max(2, Math.floor(0.09 * hits));
}
// Forward / reverse validation uses independent, immutable depth estimates.
// Do not let a correction in an earlier panorama bias the next comparison.
export function refineRanges(
  room: Space,
  shots: Shot[],
  images: Uint8Array[],
  progress: (v: number) => void,
  backend?: (mode: StereoBackend) => void,
) {
  const views: Image[] = shots.map((t, i) => ({
    ...t,
    luma: images[i],
    pick: new Float32Array(W * H),
    support: new Float32Array(W * H),
  }));
  const neighbours = views.map(t =>
    views
      .filter(o => o !== t && Math.hypot(o.c.x - t.c.x, o.c.z - t.c.z) < 4.7)
      .sort((a, b) => Math.hypot(a.c.x - t.c.x, a.c.z - t.c.z) - Math.hypot(b.c.x - t.c.x, b.c.z - t.c.z))
      .slice(0, 3),
  );
  let usedGpu = false;
  for (const [n, t] of views.entries()) {
    if (neighbours[n].length) {
      const local = tryLocalStereo(room, t, neighbours[n], () => agrees(room, t, neighbours[n]));
      backend?.(local ? "gpu" : "cpu");
      if (local) usedGpu = true;
      else {
        // A failed driver check invalidates earlier passes in the same room.
        // Recompute them before forward / reverse consistency checks.
        if (usedGpu) {
          for (let b = 0; b < n; b++) {
            if (!neighbours[b].length) continue;
            views[b].pick.fill(0);
            views[b].support.fill(0);
            search(room, views[b], neighbours[b]);
          }
          usedGpu = false;
        }
        search(room, t, neighbours[n]);
      }
    }
    progress(((n + 1) / views.length) * 0.82);
  }
  const refined = views.map(t => t.depth.slice());
  let accepted = 0;
  for (const [n, t] of views.entries()) {
    const conf = new Float32Array(W * H);
    for (let k = 0; k < t.pick.length; k++) {
      const d = t.pick[k];
      if (!d) continue;
      const a = ((k % W) + 0.5 - W / 2) / rad + t.c.offset,
        el = (H / 2 - Math.floor(k / W) - 0.5) / rad;
      const x = t.c.x + d * Math.sin(a) * Math.cos(el),
        z = t.c.z - d * Math.cos(a) * Math.cos(el),
        y = d * Math.sin(el);
      for (const o of neighbours[n]) {
        const X = x - o.c.x,
          Z = z - o.c.z,
          r = Math.hypot(X, Z),
          dist = Math.hypot(r, y);
        const u = col(Math.atan2(X, -Z) - o.c.offset),
          v = H / 2 - rad * Math.atan2(y, r);
        if (v < 1 || v >= H - 1 || r < 0.3) continue;
        const at = Math.floor(u) + W * Math.floor(v),
          measured = o.pick[at] || o.depth[at];
        const diff = Math.abs(dist - measured);
        if (!measured || diff > 0.09 + 0.055 * dist) continue;
        const score = (t.support[k] * (o.pick[at] ? 1 : 0.68)) / (1 + (diff / (0.045 + 0.032 * dist)) ** 2);
        conf[k] = Math.max(conf[k], score);
      }
      if (conf[k] > 0.2) accepted++;
    }
    // Edge-aware propagation of local inverse-depth residuals, never raw
    // colours. Untextured glass and rejected matches retain the neural prior.
    for (let y = H / 2 - 7; y < H * 0.814; y++)
      for (let x = 0; x < W; x++) {
        const k = y * W + x,
          d = t.depth[k];
        if (!d || d > 6) continue;
        let sum = 0,
          weight = 0,
          count = 0;
        for (let j = -2; j <= 2; j++)
          for (let i = -2; i <= 2; i++) {
            const off = (y + j) * W + ((x + i + W) % W);
            if (!conf[off] || Math.abs(d - t.depth[off]) > 0.06 + 0.06 * d) continue;
            const w = conf[off] / (1 + ((t.luma[off] - t.luma[k]) / 24) ** 2 + 0.38 * (i * i + j * j));
            sum += w * (1 / t.pick[off] - 1 / t.depth[off]);
            weight += w;
            count++;
          }
        if (count >= 3 && weight > 0.38) refined[n][k] = 1 / (1 / d + sum / (0.5 + weight));
      }
  }
  if (accepted > shots.length * 50) for (const [i, t] of shots.entries()) t.depth.set(refined[i]);
  progress(1);
  return accepted;
}

// Multi-room plans retain their own scale, portal locations and projection.
// Only refine existing foreground samples in a room, never span a doorway.
export function refineRoom(
  room: Space,
  views: import("./fusion").Observation[],
  images: Uint8Array[],
  progress: (v: number) => void,
  backend?: (mode: StereoBackend) => void,
) {
  if (views.length < 3 || images.length !== views.length || images.some(x => !x || x.length !== W * H))
    return false;
  if (views.some(q => q.depth.width !== 256 || q.depth.height !== 128)) return false;
  const rays = views.map(t => {
    const w = t.depth.width,
      depth = new Float32Array(W * H);
    for (let j = 0; j < H; j++)
      for (let i = 0; i < W; i++) {
        depth[j * W + i] =
          t.depth.meters[Math.floor(((j + 0.5) * w) / W) * w + Math.floor(((i + 0.5) * w) / W)];
      }
    return { c: t.camera, depth };
  });
  const hits = refineRanges(room, rays, images, progress, backend);
  if (hits < 110 * views.length) return false;
  let count = 0;
  for (const [i, view] of views.entries()) {
    const w = view.depth.width,
      h = view.depth.height;
    for (let x = 0; x < w; x++) {
      const wall = wallDistance(room.walls, view.camera, ((x + 0.5) / w - 0.5) * TAU + view.camera.offset);
      for (let y = h / 2 - 4; y < h * 0.81; y++) {
        const k = x + y * w,
          original = view.depth.meters[k],
          pitch = (0.5 - (y + 0.5) / h) * Math.PI;
        if (
          !original ||
          original * Math.cos(pitch) > wall - 0.18 ||
          view.camera.y + original * Math.sin(pitch) < 0.14
        )
          continue;
        const u = Math.floor(((x + 0.5) * W) / w),
          v = Math.floor(((y + 0.5) * W) / w);
        const d = rays[i].depth[v * W + u],
          delta = d - original;
        if (!d || Math.abs(delta) > 0.035 + 0.085 * original || Math.abs(delta) < 0.005) continue;
        view.depth.meters[k] = original + 0.54 * delta;
        count++;
      }
    }
  }
  return count > 0;
}
