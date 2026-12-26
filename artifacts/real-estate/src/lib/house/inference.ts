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

export async function neural(engine: Engine, frame: Frame, shape: Space, progress: (n: number) => void) {
  const infer = await (session ??= open(engine));
  const d = roomDepth(shape, 256),
    w = d.width,
    h = d.height,
    N = w * h;
  const weights = new Float32Array(N),
    sum = new Float32Array(N),
    sq = new Float32Array(N);
  const size = engine.size;
  for (let side = 0; side < 4; side++) {
    progress(side + 1);
    const a = (side * TAU) / 4 - shape.camera.offset;
    const raw = await infer(face(frame, a, size), size);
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
  const near = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const q = weights[i],
      v = sum[i] / q;
    if (q < 0.045 || sq[i] / q - v * v > v * v * 0.05) continue;
    const r = 1 / v,
      wall = d.meters[i],
      margin = wall - r;
    const y = shape.camera.y + r * Math.sin((0.5 - (Math.floor(i / w) + 0.5) / h) * Math.PI);
    if (y < 0.105 || y > shape.height - 0.37 || r < 0.4 || margin < Math.max(0.155, 0.092 * wall)) continue;
    near[i] = r;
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
