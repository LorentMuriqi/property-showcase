import { neural, type Engine } from "./inference";
import { scan, type Frame, type View } from "./vision";
import { assemble, type LayoutInput, type Model } from "./assemble";
import { stereo, type Grey } from "./stereo";
import { roomDepth, space, camera, reliefMesh, type Space, type Depth } from "./geometry";
import type { Plan, MapScene } from "../auraPlan";

// A single worker per build. No browser globals, remote inference, keys or
// scene URLs in this process. Transfer one resized panorama at a time.
type Job =
  | { type: "scan" | "refill"; frame: Frame }
  | { type: "layout"; config: LayoutInput }
  | {
      type: "depth";
      a: number;
      b?: number;
      engine: Engine;
      cached?: { data: string; ai: boolean; stereo: boolean };
    }
  | { type: "done" };
const views: View[] = [],
  cache = new Map<number, Frame>();
let unavailable = false;
let model: Model | undefined;
const post = (payload: unknown) => self.postMessage(payload);
function grey({ width, pixels }: Frame) {
  const values = new Float32Array((width * width) / 2);
  for (let i = 0; i < values.length; i++)
    values[i] = pixels[4 * i] * 0.2126 + pixels[4 * i + 1] * 0.7152 + pixels[4 * i + 2] * 0.0722;
  return { width, height: width / 2, values };
}
function remember(frame: Frame) {
  const id = frame.id;
  cache.delete(id);
  cache.set(id, frame);
  if (cache.size > 6) cache.delete(cache.keys().next().value!);
}

// Keep only measured foreground relative to the inferred shell. A compact
// run of index + millimetres for each sample is independent of photo colour.
function pack(shape: Space, d: Depth, source: Grey) {
  const ref = roomDepth(shape, d.width),
    w = d.width,
    h = d.height;
  const fg = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) if (d.meters[i] + 0.105 < ref.meters[i]) fg[i] = d.meters[i];
  const luma = (i: number) =>
    source.values[
      Math.floor(((Math.floor(i / w) + 0.5) * source.height) / h) * source.width +
        Math.floor((((i % w) + 0.5) * source.width) / w)
    ];
  // Close small, photometrically consistent gaps between stereo matches.
  for (let step = 0; step < 3; step++) {
    const prev = fg.slice();
    for (let i = 2 * w; i < w * (h - 2); i++) {
      if (prev[i]) continue;
      const near: number[] = [];
      const c = luma(i);
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const j = i - (i % w) + dy * w + (((i % w) + dx + w) % w);
          if (prev[j] > 0 && Math.abs(luma(j) - c) < 21) near.push(prev[j]);
        }
      if (near.length < 6) continue;
      near.sort((a, b) => a - b);
      const mid = near[near.length >> 1];
      if (
        mid + 0.12 < ref.meters[i] &&
        near.filter(n => Math.abs(mid - n) < Math.max(0.085, mid * 0.052)).length >= 6
      )
        fg[i] = mid;
    }
  }
  let bytes = "";
  for (let i = 0; i < w * h; i++)
    if (fg[i]) {
      const mm = Math.round(fg[i] * 1000);
      bytes += String.fromCharCode(i >> 8, i & 255, mm >> 8, mm & 255);
      ref.meters[i] = fg[i];
    }
  if (!bytes || reliefMesh(shape, ref, w).indices.length < 12) return "";
  return btoa(bytes);
}
const scene = (id: number): MapScene => ({ id, title: "", hotspots: [] });
async function work(job: Job) {
  if (job.type === "scan" || job.type === "refill") {
    if (job.type === "scan") {
      const view = scan(job.frame);
      if (!view) return { accepted: false };
      views.push(view);
      remember(job.frame);
      return { accepted: true, hash: view.hash };
    }
    remember(job.frame);
    return { accepted: true };
  }
  if (job.type === "layout") {
    const out = assemble(views, job.config, n => post({ step: n, total: views.length }));
    model = out.model;
    views.length = 0;
    return {
      jobs: model.levels
        .flatMap(l => l.rooms.map(r => ({ a: r.scene, b: out.pairs.find(t => t[0] === r.scene)?.[1] })))
        .reverse(),
    };
  }
  if (!model) throw Error("Mungon modeli.");
  if (job.type === "done") return model;
  if (job.type !== "depth") throw Error("Veprim i panjohur.");
  const { a, b } = job;
  if (job.cached) {
    model.detail[a] = job.cached.data;
    model.ai += Number(job.cached.ai);
    model.stereo += Number(job.cached.stereo);
    return {};
  }
  const beforeAi = model.ai,
    beforeStereo = model.stereo;
  const missing = (b == null ? [a] : [a, b]).filter(id => !cache.has(id));
  if (missing.length) return { missing };
  const level = model.levels.find(l => l.floor === model!.pins[a]?.floor);
  const room = level?.rooms.find(r => r.scene === a);
  const plan: Plan = { v: 1, floors: [], rev: "", pins: model.pins };
  if (!level || !room) return {};
  const shape = space(plan, level, room, scene(a)),
    next = b != null ? camera(plan, level, scene(b)) : null;
  if (!shape) return {};
  const frame = cache.get(a)!,
    ref = grey(frame);
  let depth: Depth | undefined;
  if (!unavailable) {
    try {
      const result = await neural(job.engine, frame, shape, face => post({ face }));
      if (result.count > 0) {
        depth = result.depth;
        model.ai++;
      }
    } catch {
      unavailable = true;
      model.unavailable = true;
    }
  }
  if (next && b != null) {
    const sample = await stereo(
      shape,
      next,
      ref,
      grey(cache.get(b)!),
      new AbortController().signal,
      () => {},
    );
    if (sample.count) {
      const base = roomDepth(shape, 256);
      depth ??= roomDepth(shape, 256);
      let used = 0;
      for (let i = 0; i < base.meters.length; i++) {
        const d = sample.depth.meters[i];
        if (d + 0.1 >= base.meters[i]) continue;
        const prior = depth.meters[i];
        if (prior !== base.meters[i] && Math.abs(prior - d) > 0.22 * d) continue;
        depth.meters[i] = d;
        used++;
      }
      if (used) model.stereo++;
    }
  }
  if (depth) {
    const data = pack(shape, depth, ref);
    if (data) {
      model.detail[a] = data;
      if (!unavailable)
        return { memo: { data, ai: model.ai > beforeAi, stereo: model.stereo > beforeStereo } };
    }
  }
  return {};
}
self.onmessage = (e: MessageEvent<Job>) => {
  void work(e.data).then(
    value => post({ value }),
    error => post({ error: error instanceof Error ? error.message : "Analiza dështoi." }),
  );
};
