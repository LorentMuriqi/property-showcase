import { fuse, thumbnail, type Observation } from "./fusion";
import { neural, predict, profile, type Patches, type Engine } from "./inference";
import { painter, type Shot } from "./bake";
import { scanDetailed, type Frame, type View } from "./vision";
import { assemble, type LayoutInput, type Model } from "./assemble";
import { stereo, type Grey } from "./stereo";
import { covers, roomDepth, space, camera, reliefMesh, type Space, type Depth } from "./geometry";
import type { Plan, MapScene } from "../auraPlan";

// A single worker per build. No browser globals, remote inference, keys or
// scene URLs in this process. Transfer one resized panorama at a time.
type Job =
  | { type: "scan" | "refill"; frame: Frame; engine: Engine; prediction?: Patches; flat?: boolean }
  | { type: "layout"; config: LayoutInput }
  | {
      type: "depth";
      a: number;
      b?: number;
      engine: Engine;
    }
  | { type: "paint"; a: number }
  | { type: "done" };
const views: View[] = [],
  cache = new Map<number, Frame>();
const fields = new Map<number, Patches>(),
  colors = new Map<number, Uint8Array>();
let unavailable = false;
let model: Model | undefined;
let atlasSize = 0,
  atlasBytes = 0;
let brush: ReturnType<typeof painter> | undefined;
let queue: number[] = [];
let owner: number | undefined;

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
  for (let step = 0; step < 2; step++) {
    const prev = fg.slice();
    for (let i = 2 * w; i < w * (h - 2); i++) {
      if (prev[i]) continue;
      const near: number[] = [];
      const c = luma(i);
      // Require support on both sides of a gap, never dilate texture
      // beyond the silhouette onto the wall behind it.
      let minX = 2,
        maxX = -2,
        minY = 2,
        maxY = -2;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const j = i - (i % w) + dy * w + (((i % w) + dx + w) % w);
          if (prev[j] > 0 && Math.abs(luma(j) - c) < 21) {
            near.push(prev[j]);
            minX = Math.min(minX, dx);
            maxX = Math.max(maxX, dx);
            minY = Math.min(minY, dy);
            maxY = Math.max(maxY, dy);
          }
        }
      if (
        near.length < 6 ||
        minX > 0 ||
        maxX < 0 ||
        minY > 0 ||
        maxY < 0 ||
        !((minX < 0 && maxX > 0) || (minY < 0 && maxY > 0))
      )
        continue;
      near.sort((a, b) => a - b);
      const mid = near[near.length >> 1];
      if (
        mid + 0.12 < ref.meters[i] &&
        near.filter(n => Math.abs(mid - n) < Math.max(0.085, mid * 0.052)).length >= 6
      )
        fg[i] = mid;
    }
  }
  // Stabilise depth on locally smooth patches in inverse metres. Leave a
  // depth jump intact when a strong image edge coincides with it.
  for (let iter = 0; iter < 3; iter++) {
    const raw = fg.slice();
    for (let i = w; i < fg.length - w; i++) {
      if (!raw[i]) continue;
      let sum = 0,
        weight = 0;
      const c = luma(i);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const j = i - (i % w) + dy * w + (((i % w) + dx + w) % w);
          const d = raw[j];
          if (!d) continue;
          const jump = Math.abs(d - raw[i]) / raw[i],
            contrast = Math.abs(luma(j) - c);
          if (jump > 0.25 || (jump > 0.1 && contrast > 28)) continue;
          const k = 1 / (1 + (contrast * contrast) / 900 + jump * jump * 54);
          sum += k / d;
          weight += k;
        }
      fg[i] = Math.min(weight / sum, ref.meters[i] - 0.11);
    }
  }
  // Only keep connected evidence. Do not use a small number of errant
  // disparity samples to lift a floating shard off a wall.
  const seen = new Uint8Array(w * h),
    queue = new Int32Array(w * h);
  for (let i = 0; i < fg.length; i++) {
    if (seen[i] || !fg[i]) continue;
    let count = 1;
    queue[0] = i;
    seen[i] = 1;
    for (let k = 0; k < count; k++) {
      const j = queue[k],
        x = j % w;
      for (const n of [x ? j - 1 : j + w - 1, x === w - 1 ? j - w + 1 : j + 1, j - w, j + w]) {
        if (!fg[n] || seen[n] || Math.abs(fg[n] - fg[j]) > Math.max(0.12, 0.135 * fg[j])) continue;
        queue[count++] = n;
        seen[n] = 1;
      }
    }
    let minY = Infinity,
      maxY = -Infinity,
      clearance = 0;
    for (let j = 0; j < count; j++) {
      const n = queue[j],
        dist = fg[n],
        p = (0.5 - (Math.floor(n / w) + 0.5) / h) * Math.PI;
      const y = shape.camera.y + dist * Math.sin(p);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      clearance = Math.max(clearance, ref.meters[n] - dist);
    }
    if (
      count < 28 ||
      maxY < 0.23 ||
      (minY > shape.camera.y - 0.1 && count < 115) ||
      (clearance < 0.32 && count < 65)
    )
      for (let j = 0; j < count; j++) fg[queue[j]] = 0;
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
    let field = job.prediction ?? fields.get(job.frame.id);
    if (!field && !unavailable) {
      try {
        field = await predict(job.engine, job.frame, face => post({ face }));
      } catch {
        unavailable = true;
      }
    }
    if (field) {
      fields.delete(job.frame.id);
      fields.set(job.frame.id, field);
      if (fields.size > 72) fields.delete(fields.keys().next().value!);
    }
    if (job.type === "scan") {
      const view = scanDetailed(job.frame, field ? profile(field) : undefined);
      if (!view) return { accepted: false };
      views.push(view);
    }
    if (job.flat) return { accepted: true, prediction: job.prediction ? undefined : field };
    colors.delete(job.frame.id);
    colors.set(job.frame.id, thumbnail(job.frame));
    if (colors.size > 48) colors.delete(colors.keys().next().value!);
    remember(job.frame);
    return { accepted: true, prediction: job.prediction ? undefined : field };
  }
  if (job.type === "layout") {
    const out = assemble(views, job.config, n => post({ step: n, total: views.length }));
    model = out.model;
    if (job.config.r2) {
      const n = model.levels.reduce((s, x) => s + x.rooms.length, 0);
      atlasSize = n <= 4 ? 1280 : n <= 16 ? 1024 : n <= 48 ? 768 : n <= 110 ? 512 : 384;
      model.atlases = {};
    }
    if (unavailable) model.unavailable = true;
    views.length = 0;
    return {
      jobs: model.levels
        .flatMap(l => l.rooms.map(r => ({ a: r.scene, b: out.pairs.find(t => t[0] === r.scene)?.[1] })))
        .reverse(),
    };
  }
  if (!model) throw Error("Mungon modeli.");
  if (job.type === "done") {
    if (unavailable) model.unavailable = true;
    return model;
  }
  if (job.type === "paint") {
    if (!brush || owner !== job.a || !model.atlases) throw Error("Mungon pamja e dhomës.");
    while (queue.length) {
      const id = queue[0],
        img = cache.get(id);
      if (!img) return { missing: id };
      brush.draw(img);
      queue.shift();
      cache.delete(id);
      colors.delete(id);
      fields.delete(id);
    }
    const atlas = await brush.finish();
    if ((atlasBytes += atlas.image.length) > 10900000 || atlas.image.length > 2300000)
      throw Error("Modeli është shumë i madh. Ndaje turin në pjesë ose përdor rindërtimin standard.");
    model.atlases[job.a] = atlas;
    brush = undefined;
    owner = undefined;
    return {};
  }
  if (job.type !== "depth") throw Error("Veprim i panjohur.");
  const { a, b } = job;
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
  const primary = fields.get(a);
  if (primary) {
    const result = neural(primary, shape);
    if (result.count > 0) depth = result.depth;
  }
  let second: Depth | undefined;
  if (next && b != null && fields.has(b)) {
    const alt = { ...shape, camera: next, id: b };
    const result = neural(fields.get(b)!, alt);
    if (result.count > 0) second = result.depth;
  }
  if (next && b != null) {
    const sample = await stereo(
      shape,
      next,
      ref,
      grey(cache.get(b)!),
      new AbortController().signal,
      fraction => post({ depthPart: fraction * 0.6 }),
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
    post({ depthPart: 0.66 });
    const peers: Observation[] = [];
    const picture = colors.get(a);
    if (primary && picture) {
      if (next && b != null && second && colors.has(b))
        peers.push({ camera: next, depth: second, rgb: colors.get(b)! });
      for (const [id, patch] of fields) {
        if (peers.length >= 5) break;
        if (id === a || id === b || model.approximate?.includes(id)) continue;
        const pin = model.pins[id],
          rgb = colors.get(id);
        if (!pin || pin.floor !== level.floor || !rgb || !covers(room.polygon, pin.x, pin.y)) continue;
        const view = camera(plan, level, scene(id));
        if (!view || peers.some(t => Math.hypot(view.x - t.camera.x, view.z - t.camera.z) < 0.25)) continue;
        const distance = Math.hypot(shape.camera.x - view.x, shape.camera.z - view.z);
        if (distance < 0.25 || distance > 5.25) continue;
        const observation = neural(patch, { ...shape, camera: view, id });
        if (observation.count) peers.push({ camera: view, rgb, depth: observation.depth });
      }
      fuse(shape, depth, picture, peers);
    }
    post({ depthPart: 0.9 });
    if (atlasSize) {
      if (primary) model.ai++;
    } else {
      const data = pack(shape, depth, ref);
      if (data) {
        model.detail[a] = data;
        if (primary) model.ai++;
        if (next && b != null && second) {
          const other = pack({ ...shape, camera: next, id: b }, second, grey(cache.get(b)!));
          if (other) {
            model.detail[b] = other;
            model.partners[a] = b;
          }
        }
      }
    }
  }
  if (atlasSize) {
    // Every accepted view participates in registration. Only well-placed
    // cameras can supply pixels. Stream evicted frames again, one at a time.
    const shots: Shot[] = [];
    const bad = new Set(model.approximate);
    for (const [key, pin] of Object.entries(model.pins)) {
      const id = Number(key);
      if (bad.has(id) || pin.floor !== level.floor || !covers(room.polygon, pin.x, pin.y)) continue;
      const c = camera(plan, level, scene(id));
      if (!c) continue;
      const patch = fields.get(id);
      const shapeAt = { ...shape, camera: c, id };
      const range =
        (id === a ? depth : id === b ? second : undefined) ??
        (patch ? neural(patch, shapeAt).depth : roomDepth(shapeAt, 256));
      shots.push({ id, camera: c, depth: range, rgb: colors.get(id) });
    }
    brush = painter(shape, shots, atlasSize);
    owner = a;
    queue = shots.map(s => s.id).sort((x, y) => Number(cache.has(y)) - Number(cache.has(x)));
    return {};
  }
  fields.delete(a);
  colors.delete(a);
  if (b != null) {
    fields.delete(b);
    colors.delete(b);
  }
  return {};
}
self.onmessage = (e: MessageEvent<Job>) => {
  void work(e.data).then(
    value => post({ value }),
    error => post({ error: error instanceof Error ? error.message : "Analiza dështoi." }),
  );
};
