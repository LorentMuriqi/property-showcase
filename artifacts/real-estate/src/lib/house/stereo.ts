import { TAU, backproject, roomDepth, type Camera, type Space, type Depth } from "./geometry";

// Optional authoring-only stereo. Input images must be level, registered
// equirectangular panoramas at the same camera height and in the same room.
// The shell bounds the search. Reject weak, ambiguous or inconsistent matches
// instead of filling holes with invented objects.
export type Grey = { width: number; height: number; values: Float32Array };
export function grey(canvas: HTMLCanvasElement): Grey {
  const { width, height } = canvas,
    rgb = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
  const values = new Float32Array(width * height);
  for (let i = 0; i < values.length; i++)
    values[i] = 0.2126 * rgb[4 * i] + 0.7152 * rgb[4 * i + 1] + 0.0722 * rgb[4 * i + 2];
  return { width, height, values };
}
const wrapped = (a: number, w: number) => (a < 0 ? a + w : a >= w ? a - w : a);
function sample(im: Grey, x: number, y: number) {
  const { width: w, height: h, values: d } = im;
  if (y < 0 || y >= h - 1) return 0;
  const i = Math.floor(x),
    j = Math.floor(y),
    a = wrapped(i, w),
    b = wrapped(i + 1, w),
    fx = x - i,
    fy = y - j;
  return (
    (d[j * w + a] * (1 - fx) + d[j * w + b] * fx) * (1 - fy) +
    (d[(j + 1) * w + a] * (1 - fx) + d[(j + 1) * w + b] * fx) * fy
  );
}
function project(c: Camera, x: number, y: number, z: number, w: number) {
  const dx = x - c.x,
    dz = z - c.z;
  const u = (Math.atan2(dx, -dz) - c.offset) / TAU + 0.5;
  return [
    (u - Math.floor(u)) * w - 0.5,
    ((0.5 - Math.atan2(y - c.y, Math.hypot(dx, dz)) / Math.PI) * w) / 2 - 0.5,
  ];
}
const delta = [-2, 0, 2];
const abort = () => new DOMException("U anulua", "AbortError");
async function sweep(
  space: Space,
  second: Camera,
  ref: Grey,
  other: Grey,
  signal: AbortSignal,
  progress: (n: number) => void,
) {
  const w = 256,
    h = w / 2,
    env = roomDepth(space, w),
    out = new Float32Array(w * h);
  const a = space.camera,
    W = ref.width,
    patch = new Float32Array(9);
  const baseline = Math.hypot(a.x - second.x, a.z - second.z);
  let start = performance.now();
  for (let row = 6; row < h - 6; row++) {
    if (signal.aborted) throw abort();
    if (performance.now() - start > 10) {
      progress(row / h);
      await new Promise(resolve => setTimeout(resolve, 0));
      start = performance.now();
    }
    for (let col = 0; col < w; col++) {
      const index = row * w + col,
        max = env.meters[index];
      if (max < 0.55) continue;
      const u = (col + 0.5) / w,
        v = (row + 0.5) / h;
      const [x, y, z] = backproject(a, u, v, 1);
      const dx = x - a.x,
        dy = y - a.y,
        dz = z - a.z;
      if (
        Math.abs(dx * (second.z - a.z) - dz * (second.x - a.x)) + 0.45 * Math.abs(dy) * baseline <
        0.1 * baseline
      )
        continue;
      let mean = 0,
        k = 0;
      for (const j of delta)
        for (const i of delta) {
          const s = sample(ref, u * W - 0.5 + i, (v * W) / 2 - 0.5 + j);
          patch[k++] = s;
          mean += s / 9;
        }
      let energy = 0;
      for (k = 0; k < 9; k++) {
        patch[k] -= mean;
        energy += patch[k] * patch[k];
      }
      if (energy < 9 * 5 * 5) continue;
      let best = 0.77,
        runner = -1,
        dBest = 0,
        lastU = -1,
        lastV = -1;
      const steps = Math.min(112, Math.ceil(46 + baseline * 14));
      // Uniform steps in disparity, with a near limit relative to baseline.
      const far = 1 / max,
        near = 1 / Math.min(max * 0.95, Math.max(0.38, baseline * 0.38));
      for (let j = 0; j <= steps; j++) {
        const d = 1 / (far + ((near - far) * j) / steps);
        const bx = a.x + dx * d,
          by = a.y + dy * d,
          bz = a.z + dz * d;
        const d2 = (bx - second.x) ** 2 + (bz - second.z) ** 2 + (by - second.y) ** 2;
        if (d2 < 0.12 || d2 > 9 * d * d || d2 < (d * d) / 9) continue;
        const [sx, sy] = project(second, bx, by, bz, W);
        if (sy < 3 || sy > W / 2 - 4 || Math.abs(sx - lastU) + Math.abs(sy - lastV) < 0.52) continue;
        lastU = sx;
        lastV = sy;
        let dot = 0,
          sum = 0,
          sq = 0;
        k = 0;
        for (const aY of delta)
          for (const aX of delta) {
            const p = sample(other, sx + aX, sy + aY);
            sum += p;
            sq += p * p;
            dot += patch[k++] * p;
          }
        const en = sq - (sum * sum) / 9;
        if (en < 144 || dot <= 0) continue;
        const score = dot / Math.sqrt(energy * en);
        if (score > best) {
          if (dBest && Math.abs(d - dBest) > d * 0.1) runner = Math.max(runner, best);
          dBest = d;
          best = score;
        } else if (Math.abs(d - dBest) > d * 0.1) runner = Math.max(runner, score);
      }
      if (best > 0.89 && best - runner > 0.045) out[index] = dBest;
    }
  }
  return { width: w, height: h, meters: out };
}
export async function stereo(
  space: Space,
  other: Camera,
  ref: Grey,
  pair: Grey,
  signal: AbortSignal,
  progress: (n: number) => void,
) {
  if (ref.width !== pair.width || ref.width !== ref.height * 2 || pair.height !== ref.height)
    throw Error("Panoramat duhet të jenë 2:1.");
  if (Math.hypot(space.camera.x - other.x, space.camera.z - other.z) < 0.18)
    throw Error("Kamerat janë shumë afër për triangulim.");
  const a = await sweep(space, other, ref, pair, signal, n => progress(n * 0.47));
  const b = await sweep({ ...space, camera: other }, space.camera, pair, ref, signal, n =>
    progress(0.47 + n * 0.47),
  );
  if (signal.aborted) throw abort();
  const { width: w, height: h } = a;
  const output: Depth = roomDepth(space, w);
  const measured = new Float32Array(w * h);
  let count = 0;
  for (let i = 0; i < measured.length; i++) {
    const d = a.meters[i];
    if (!d || d >= output.meters[i] - 0.05) continue;
    const p = backproject(space.camera, ((i % w) + 0.5) / w, (Math.floor(i / w) + 0.5) / h, d);
    const [u, v] = project(other, ...p, w);
    const expected = Math.hypot(p[0] - other.x, p[1] - other.y, p[2] - other.z);
    let ok = false;
    for (let r = -1; r <= 1 && !ok; r++)
      for (let s = -1; s <= 1; s++) {
        const from = b.meters[(Math.round(v) + r) * w + wrapped(Math.round(u) + s, w)];
        if (from && Math.abs(expected - from) < Math.max(0.07, expected * 0.052)) {
          ok = true;
          break;
        }
      }
    if (ok) measured[i] = d;
  }
  // Require local support, fill just a one-pixel gap when consistent.
  for (let y = 1; y < h - 1; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x,
        near: number[] = [];
      for (let r = -1; r <= 1; r++)
        for (let s = -1; s <= 1; s++) {
          const d = measured[(y + r) * w + wrapped(x + s, w)];
          if (d) near.push(d);
        }
      if (near.length < (measured[i] ? 3 : 6)) continue;
      near.sort((l, r) => l - r);
      const d = near[near.length >> 1];
      if (near.filter(n => Math.abs(n - d) < Math.max(0.11, d * 0.09)).length < (measured[i] ? 3 : 5))
        continue;
      if (d < output.meters[i] - 0.06) {
        output.meters[i] = d;
        count++;
      }
    }
  progress(1);
  return { depth: output, count };
}
