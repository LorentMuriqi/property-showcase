import { camera, covers, space, type Camera, type Space } from "./geometry";
import type { Atlas, Block } from "./atlas";
import type { BuildParams } from "./autoBuild";
import type { MapScene } from "../auraPlan";
import { photoFrame, type Registration } from "./capture";

function check(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Anuluar", "AbortError");
}
async function encode(pixels: Uint8ClampedArray, size: number, compact = false) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("Nuk u krijua tekstura.");
  try {
    const frame = ctx.createImageData(size, size);
    frame.data.set(pixels);
    ctx.putImageData(frame, 0, 0);
    let format = "image/webp";
    const compress = (q: number) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, format, q));
    for (const quality of compact ? [0.81, 0.75, 0.66] : [0.9, 0.79, 0.66]) {
      let blob = await compress(quality);
      // Some browsers decode WebP but only encode PNG or JPEG.
      if (!blob || blob.type !== format) {
        format = "image/jpeg";
        blob = await compress(quality);
      }
      if (!blob || blob.type !== format) throw Error("Nuk u kompresua tekstura.");
      if (blob.size > 1724999) continue;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 16384)
        binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
      return btoa(binary);
    }
    throw Error("Tekstura është tepër e madhe.");
  } finally {
    canvas.width = canvas.height = 1;
  }
}

type Shot = { scene: MapScene; view: Camera };
type Task = { space: Space; blocks: Block[]; shots: Shot[] };
export async function bakeSurfaces(
  p: BuildParams,
  registration: Registration,
  signal: AbortSignal,
  report: (s: string) => void,
  guided: boolean,
) {
  const { model, objects } = registration;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
  const limited = memory <= 2 || navigator.hardwareConcurrency <= 2;
  const tasks: Task[] = [];
  const plan = { ...p.plan, pins: model.pins };
  for (const level of model.levels)
    for (const room of level.rooms) {
      const blocks = objects[room.scene],
        source = p.scenes.find(s => s.id === room.scene);
      if (!blocks || !source) continue;
      const shape = space(plan, level, room, source);
      if (!shape) continue;
      const shots: Shot[] = [];
      for (const scene of p.scenes) {
        const pin = plan.pins[scene.id];
        if (
          !pin ||
          pin.floor !== level.floor ||
          !covers(room.polygon, pin.x, pin.y) ||
          model.approximate?.includes(scene.id)
        )
          continue;
        const view = camera(plan, level, scene);
        if (view) shots.push({ scene, view });
      }
      if (shots.length) tasks.push({ space: shape, blocks, shots });
    }
  if (!tasks.length) return;
  const total = tasks.reduce((n, j) => n + j.shots.length, 0);
  const quality = limited || total > 36 ? 2048 : total <= 8 && memory >= 6 ? 6144 : 3456;
  const worker = new Worker(new URL("./surface.worker.ts", import.meta.url), { type: "module" });
  let mesh: string | undefined, wallTiles: Atlas["wallTiles"];
  const send = (message: unknown, transfer: Transferable[] = []) =>
    new Promise<Uint8ClampedArray>((resolve, reject) => {
      check(signal);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
      }
      const cancel = () => {
        done();
        reject(new DOMException("Anuluar", "AbortError"));
      };
      const fail = () => {
        done();
        reject(Error("Përpunimi i teksturave dështoi."));
      };
      const timer = setTimeout(fail, 60000);
      signal.addEventListener("abort", cancel, { once: true });
      worker.onerror = worker.onmessageerror = fail;
      worker.onmessage = ({ data }) => {
        done();
        if (data.error) reject(Error(data.error));
        else {
          if (data.mesh) {
            mesh = data.mesh;
            wallTiles = data.wallTiles;
          }
          resolve(data.pixels);
        }
      };
      try {
        worker.postMessage(message, transfer);
      } catch (e) {
        done();
        reject(e);
      }
    });
  const output: Record<string, Atlas> = {};
  const range = guided ? 87 : 18;
  let processed = 0,
    budget = 11500000 - JSON.stringify(model).length;
  try {
    for (const task of tasks) {
      const { space: shape, blocks, shots } = task;
      const size =
        registration.volumes?.[shape.id] && tasks.length <= 4
          ? limited
            ? 1024
            : 1536
          : limited
            ? 768
            : tasks.length > 64
              ? 512
              : tasks.length > 24
                ? 768
                : tasks.length > 10
                  ? 1024
                  : tasks.length > 4
                    ? 1280
                    : shots.length > 2
                      ? 2048
                      : 1536;
      const relief = registration.relief?.[shape.id];
      mesh = undefined;
      wallTiles = undefined;
      const volume = registration.volumes?.[shape.id];
      await send(
        {
          type: "begin",
          room: shape,
          blocks,
          size,
          automatic: !guided,
          relief,
          volume,
          refineSurfaces: registration.refineSurfaces,
        },
        volume ? [volume.field.buffer] : [],
      );
      for (const s of shots) {
        check(signal);
        report("Teksturat 3D · panorama " + (processed + 1) + "/" + total);
        const canvas = await photoFrame(s.scene, quality, signal, !!p.force);
        try {
          check(signal);
          const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
          const width = canvas.width;
          canvas.width = canvas.height = 1;
          const radial = registration.ranges?.[s.scene.id];
          await send(
            { type: "photo", camera: s.view, width, pixels, range: radial },
            radial ? [pixels.buffer, radial.buffer] : [pixels.buffer],
          );
        } finally {
          canvas.width = canvas.height = 1;
        }
        processed++;
        p.progress?.({ flat: 97, volume: Math.floor(97 - range + (range * processed) / total) });
      }
      const pixels = await send({ type: "finish" });
      const image = await encode(pixels, size, !!mesh);
      const item: Atlas = { v: 2, image, blocks, size, views: shots.length };
      if (mesh) {
        item.mesh = mesh;
        if (wallTiles) item.wallTiles = wallTiles;
      } else if (relief) item.relief = relief;
      if (registration.refineSurfaces) item.refineSurfaces = true;
      const used = JSON.stringify(item).length + 20;
      if (used > budget) {
        if (guided) throw Error("Teksturat e kalojnë kufirin e modelit.");
        break;
      }
      budget -= used;
      output[shape.id] = item;
    }
    check(signal);
    if (Object.keys(output).length) model.atlases = output;
  } finally {
    worker.terminate();
  }
}
