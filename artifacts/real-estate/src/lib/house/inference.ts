import { clamp, roomDepth, TAU, type Space, type Depth } from "./geometry";
import type { Frame } from "./vision";

// Offline, single-threaded ONNX inference inside the admin module worker.
// Map files emitted by Vite are addressed explicitly (hashed production URLs).
export type Engine = { runtime: string; module: string; wasm: string; weights: string; size: number };
type Tensor = { data: Float32Array; dims: number[]; dispose: () => void };
type Ort = {
  env: { wasm: { numThreads: number; proxy: boolean; wasmPaths: { mjs: string; wasm: string } } };
  Tensor: new (type: "float32", data: Float32Array, shape: number[]) => Tensor;
  InferenceSession: {
    create: (
      data: Uint8Array,
      opts: { executionProviders: string[] },
    ) => Promise<{
      run: (input: { pixel_values: Tensor }) => Promise<{ predicted_depth: Tensor }>;
    }>;
  };
};
async function open(engine: Engine) {
  const ort: Ort = await import(/* @vite-ignore */ engine.runtime);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = { mjs: engine.module, wasm: engine.wasm };
  const response = await fetch(engine.weights, { credentials: "omit", cache: "force-cache" });
  if (!response.ok || !response.body) throw Error("Nuk u hap modeli i thellësisë.");
  const buf = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  if (buf.byteLength !== 27258801) throw Error("Skedari i modelit është i paplotë.");
  const session = await ort.InferenceSession.create(new Uint8Array(buf), { executionProviders: ["wasm"] });
  return async (input: Float32Array, n: number) => {
    const tensor = new ort.Tensor("float32", input, [1, 3, n, n]);
    try {
      const { predicted_depth: result } = await session.run({ pixel_values: tensor });
      try {
        if (result.data.length !== n * n) throw Error("Përmasa e thellësisë nuk përputhet.");
        return result.data.slice();
      } finally {
        result.dispose();
      }
    } finally {
      tensor.dispose();
    }
  };
}
let session: ReturnType<typeof open> | null = null;
const tilt = -0.135,
  ct = Math.cos(tilt),
  st = Math.sin(tilt),
  fov = 1.345;
// Project four overlapping rectilinear cameras. Each view has its own
// focal axis. Raw disparities from different views are never averaged.
function face(frame: Frame, yaw: number, n: number) {
  const { width: w, pixels: p } = frame,
    h = w / 2;
  const input = new Float32Array(n * n * 3);
  const mean = [0.485, 0.456, 0.406],
    sd = [0.229, 0.224, 0.225];
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const x = (((i + 0.5) * 2) / n - 1) * fov,
        y = (1 - ((j + 0.5) * 2) / n) * fov,
        z = ct - st * y;
      const u = w * (0.5 + (yaw + Math.atan2(x, z)) / TAU) - 0.5;
      const v = h * (0.5 - Math.atan2(st + ct * y, Math.hypot(z, x)) / Math.PI) - 0.5;
      const a = (Math.floor(u) + 2 * w) % w,
        b = Math.floor(v),
        r = u - Math.floor(u),
        s = v - b;
      const ia = (b * w + a) * 4,
        ib = (b * w + ((a + 1) % w)) * 4;
      for (let k = 0; k < 3; k++) {
        const l = p[ia + k] + r * (p[ib + k] - p[ia + k]);
        const t = p[ia + w * 4 + k] + r * (p[ib + w * 4 + k] - p[ia + w * 4 + k]);
        input[k * n * n + j * n + i] = ((l + s * (t - l)) / 255 - mean[k]) / sd[k];
      }
    }
  return input;
}
type Point = { id: number; raw: number; inv: number; dot: number; weight: number; anchor: number };
function samples(shape: Space, shell: Depth, map: Float32Array, n: number, yaw: number) {
  const points: Point[] = [],
    w = shell.width,
    h = shell.height;
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const a = ((i + 0.5) / w - 0.5) * TAU - yaw,
        p = (0.5 - (j + 0.5) / h) * Math.PI;
      const x = Math.sin(a) * Math.cos(p),
        z = Math.cos(a) * Math.cos(p),
        y = Math.sin(p);
      const dot = ct * z + st * y;
      if (dot < 0.25) continue;
      const u = 0.5 + (0.5 * x) / (dot * fov),
        v = 0.5 - (0.5 * (ct * y - st * z)) / (dot * fov);
      if (u < 0.014 || u > 0.986 || v < 0.014 || v > 0.986) continue;
      const xx = u * n - 0.5,
        yy = v * n - 0.5,
        idx = Math.floor(yy) * n + Math.floor(xx);
      const fx = xx % 1,
        fy = yy % 1;
      const raw =
        (1 - fy) * ((1 - fx) * map[idx] + fx * map[idx + 1]) +
        fy * ((1 - fx) * map[idx + n] + fx * map[idx + n + 1]);
      const id = j * w + i,
        r = shell.meters[id],
        elev = shape.camera.y + r * y;
      if (!Number.isFinite(raw) || r <= 0) continue;
      const weight = Math.min(1, 7 * Math.min(u, v, 1 - u, 1 - v));
      const anchor =
        (elev > shape.height - 0.55 ? 1.5 : elev < 0.04 && p < -0.78 ? 1.25 : elev > 1.25 ? 0.62 : 0.16) *
        weight;
      points.push({ id, raw, inv: 1 / (dot * r), dot, weight, anchor });
    }
  return points;
}

// Estimate a separate inverse-Z scale and bias per face, constrained by
// ceiling, known floor plane and walls. Iteratively suppress occlusions.
function fit(all: Point[]) {
  const points = all.filter((_, i) => i % 3 === 0);
  let slope = 0,
    offset = 0;
  for (let step = 0; step < 6; step++) {
    let a = 0,
      b = 0,
      c = 0,
      d = 0,
      e = 0;
    for (const { raw: x, inv: y, anchor: w } of points) {
      const err = step ? (x * slope + offset - y) / y : 0;
      const k = w / (1 + (err / (step < 3 ? 0.25 : 0.135)) ** 2);
      a += k;
      b += k * x;
      c += k * y;
      d += k * x * x;
      e += k * x * y;
    }
    if (a < 20 || a * d - b * b < 0.0001) return null;
    slope = (a * e - b * c) / (a * d - b * b);
    offset = (c - slope * b) / a;
  }
  const support = points.filter(t => t.anchor > 0.5);
  const good = support.filter(t => Math.abs(slope * t.raw + offset - t.inv) < 0.24 * t.inv);
  return slope > 0 && Number.isFinite(slope) && good.length > support.length * 0.44
    ? { slope, offset }
    : null;
}

// Use a stable panorama coordinate system so changing links never changes
// the monocular prediction. Keep compact patches, not the input images.
const resolution = 160;
export type Patches = { data: Uint8Array; scales: number[] };
export function compress(maps: Float32Array[], n: number): Patches {
  const data = new Uint8Array(4 * resolution * resolution),
    scales: number[] = [];
  for (let f = 0; f < 4; f++) {
    const raw = maps[f];
    let peak = 0;
    for (const v of raw) if (v > peak) peak = v;
    if (!(peak > 0 && Number.isFinite(peak))) throw Error("Thellësi e pavlefshme");
    scales.push(peak / 255);
    for (let y = 0; y < resolution; y++)
      for (let x = 0; x < resolution; x++) {
        const u = ((x + 0.5) * n) / resolution - 0.5,
          v = ((y + 0.5) * n) / resolution - 0.5,
          ix = Math.floor(u),
          iy = Math.floor(v),
          p = iy * n + ix,
          s = u - ix,
          t = v - iy;
        const z =
          (1 - t) * ((1 - s) * raw[p] + s * raw[p + 1]) + t * ((1 - s) * raw[p + n] + s * raw[p + n + 1]);
        data[(f * resolution + y) * resolution + x] = clamp(Math.round(z / scales[f]), 0, 255);
      }
  }
  return { data, scales };
}
export async function predict(engine: Engine, frame: Frame, progress: (n: number) => void) {
  const infer = await (session ??= open(engine));
  const maps: Float32Array[] = [];
  for (let s = 0; s < 4; s++) {
    maps.push(await infer(face(frame, (s * TAU) / 4, engine.size), engine.size));
    progress(s + 1);
  }
  return compress(maps, engine.size);
}
const expand = (p: Patches, side: number) =>
  Float32Array.from(
    p.data.subarray(side * resolution * resolution, (side + 1) * resolution * resolution),
    x => x * p.scales[side],
  );

// Locate the break in slope between wall and ceiling or floor in disparity
// space. This is invariant to the unknown scale and bias of relative depth.
// Reject flat curves and poorly observed contacts, e.g. a near wall.
export function profile(prediction: Patches) {
  const n = resolution;
  const output = new Float32Array(256);
  for (let side = 0; side < 4; side++) {
    const map = expand(prediction, side);
    for (let k = -32; k < 32; k++) {
      const a = ((k + 0.5) * TAU) / 256,
        c = Math.cos(a),
        s = Math.sin(a),
        col = (128 + side * 64 + k) % 256;
      const estimates: number[] = [];
      for (const sign of [1, -1]) {
        const data: number[] = [];
        for (let i = 0; i <= 36; i++) {
          const slope = sign * (i + 1) * 0.037;
          const z = ct * c + st * slope;
          const x = (0.5 + (0.5 * s) / (fov * z)) * n - 0.5,
            y = (0.5 - (0.5 * (ct * slope - st * c)) / (fov * z)) * n - 0.5;
          if (x < 2 || x > n - 3 || y < 1 || y >= n - 2) break;
          const ix = Math.floor(x),
            iy = Math.floor(y),
            r = y - iy;
          let total = 0;
          for (let q = -1; q <= 1; q++)
            total += ((1 - r) * map[iy * n + ix + q] + r * map[(iy + 1) * n + ix + q]) / 3;
          data.push(total * z);
        }
        const l = data.length;
        if (l < 14) continue;
        const last = data[l - 1],
          first = data[0],
          span = last - first;
        if (span < 0.18 * last) continue;
        let best = 0.04,
          cut = -1;
        for (let i = 3; i < l - 4; i++) {
          const lo = data.slice(0, i),
            start = lo.reduce((x, y) => x + y, 0) / lo.length;
          if (last - start < 0.17 * last) continue;
          let error = 0;
          for (let j = 0; j < l; j++) {
            const v = start + (last - start) * Math.max(0, (j - i) / (l - 1 - i));
            error += Math.min(0.12, ((data[j] - v) / (last - start)) ** 2);
          }
          if (error / l < best) {
            best = error / l;
            cut = i;
          }
        }
        if (cut > 3) estimates.push((sign > 0 ? 1.25 : 1.5) / (0.037 * (cut + 1)));
      }
      if (estimates.length) output[col] = estimates[0];
    }
  }
  const smooth = output.slice();
  for (let i = 0; i < 256; i++) {
    const ns: number[] = [];
    for (let j = -4; j <= 4; j++) {
      const v = output[(i + j + 256) % 256];
      if (v) ns.push(v);
    }
    ns.sort((a, b) => a - b);
    smooth[i] = ns.length >= 4 ? ns[ns.length >> 1] : 0;
  }
  return smooth;
}
export function neural(prediction: Patches, shape: Space) {
  const d = roomDepth(shape, 256),
    w = d.width,
    h = d.height,
    N = w * h;
  const weights = new Float32Array(N),
    sum = new Float32Array(N),
    sq = new Float32Array(N);
  const size = resolution;
  for (let side = 0; side < 4; side++) {
    const a = (side * TAU) / 4;
    const raw = expand(prediction, side);
    const pts = samples(shape, d, raw, size, a),
      line = fit(pts);
    if (!line) continue;
    for (const t of pts) {
      const i = t.id,
        inv = (line.slope * t.raw + line.offset) * t.dot;
      if (inv <= 0.03 || inv > 3.2) continue;
      const k = t.weight * t.weight;
      sum[i] += inv * k;
      sq[i] += inv * inv * k;
      weights[i] += k;
    }
  }
  // A global inverse-depth fit can lift an entire piece of floor, or
  // peel a full-height wall off its support. Re-anchor the local inverse
  // range on the upper wall and on floor rays well below the horizon.
  const horizontal = new Float32Array(N),
    wallInv = new Float32Array(w);
  const pitch = Array.from({ length: h }, (_, y) => (0.5 - (y + 0.5) / h) * Math.PI);
  const invFloor = pitch.map(p => -Math.tan(p) / shape.camera.y);
  const quantile = (q: number[], p: number) =>
    q.length ? q.sort((a, b) => a - b)[Math.floor((q.length - 1) * p)] : 0;
  const origins = new Float32Array(w),
    scales = new Float32Array(w).fill(1);
  for (let x = 0; x < w; x++) {
    const base = 1 / (d.meters[(h / 2) * w + x] * Math.cos(pitch[h / 2]));
    wallInv[x] = base;
    const anchors: number[] = [],
      floor: number[] = [];
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      if (weights[i] < 0.045) continue;
      const inv = sum[i] / weights[i] / Math.cos(pitch[y]);
      horizontal[i] = inv;
      if (pitch[y] > 0.035 && Math.tan(pitch[y]) / base < shape.height - shape.camera.y - 0.06)
        anchors.push(inv);
    }
    const origin = quantile(anchors, 0.32) || base;
    origins[x] = origin - base;
    for (let y = Math.round(0.7 * h); y <= Math.round(0.795 * h); y++) {
      const inv = horizontal[y * w + x];
      if (inv && invFloor[y] > base + 0.2 && inv > origin + 0.12)
        floor.push((invFloor[y] - base) / (inv - origin));
    }
    if (floor.length >= 3) scales[x] = clamp(quantile(floor, 0.56), 0.6, 1.8);
  }
  const near = new Float32Array(N);
  for (let x = 0; x < w; x++) {
    const local = Array.from({ length: 7 }, (_, i) => (x + w + i - 3) % w);
    const shift =
      0.45 * origins[x] +
      0.55 *
        quantile(
          local.map(j => origins[j]),
          0.5,
        );
    const scale = quantile(
      local.map(j => scales[j]),
      0.52,
    );
    for (let y = 0; y < h; y++) {
      const i = y * w + x,
        inv = horizontal[i],
        q = weights[i],
        v = sum[i] / q;
      if (!inv || sq[i] / q - v * v > v * v * 0.045) continue;
      const base = wallInv[x];
      const localInv = base + (inv - base - shift) * scale;
      if (localInv <= Math.max(base, invFloor[y])) continue;
      const r = 1 / (localInv * Math.cos(pitch[y])),
        wall = d.meters[i],
        margin = wall - r;
      const elev = shape.camera.y + r * Math.sin(pitch[y]);
      if (elev < 0.135 || elev > shape.height - 0.45 || r < 0.35 || margin < Math.max(0.17, 0.09 * wall))
        continue;
      // No artificial folds caused by sub-pixel uncertainty near the horizon.
      if (elev > shape.camera.y - 0.06 && localInv - base < 0.16) continue;
      near[i] = r;
    }
  }
  // Edge-aware median: retain discontinuities while removing isolated
  // disparity spikes and weak depth ripples close to a planar wall.
  const valid = new Uint8Array(N);
  for (let i = w; i < N - w; i++) {
    const r = near[i];
    if (!r) continue;
    const around: number[] = [];
    for (let y = -1; y <= 1; y++)
      for (let x = -1; x <= 1; x++) {
        const n = near[i - (i % w) + y * w + (((i % w) + x + w) % w)];
        if (n && Math.abs(n - r) < Math.max(0.17, r * 0.11)) around.push(n);
      }
    if (around.length < 5) continue;
    valid[i] = 1;
    around.sort((a, b) => a - b);
    d.meters[i] = around[around.length >> 1];
  }
  return { depth: d, count: valid.reduce((s, q) => s + q, 0) };
}
