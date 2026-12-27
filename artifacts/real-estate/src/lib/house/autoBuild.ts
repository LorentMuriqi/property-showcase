import type { MapScene, Plan, Auto3D } from "../auraPlan";
import type { Model, LayoutInput } from "./assemble";
import { panorama } from "./media";
import { supabase } from "../supabase";

import type { Patches } from "./inference";
export type Memo = Map<string, Patches>;
export type BuildParams = {
  owner: string;
  client: boolean;
  scenes: MapScene[];
  plan: Plan;
  stamp: string;
  enable: boolean;
  memo: Memo;
};
type Report = (message: string) => void;
const stop = () => new DOMException("U anulua", "AbortError");
function check(signal: AbortSignal) {
  if (signal.aborted) throw stop();
}
function uuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  return Array.from(
    b,
    (v, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + v.toString(16).padStart(2, "0"),
  ).join("");
}

async function analyse(p: BuildParams, signal: AbortSignal, report: Report): Promise<Model> {
  const { plan, scenes } = p;
  const count = scenes.length;
  const cfg: LayoutInput = { floors: plan.floors.map(f => f.id), pins: plan.pins, links: [] };

  const byId = new Map(scenes.map(s => [s.id, s]));
  for (const scene of scenes)
    for (const l of scene.hotspots ?? []) {
      const id = Number(l.toSceneId ?? l.to_scene_id),
        target = (l as { targetYaw?: number | null }).targetYaw;
      if (Number.isFinite(l.yaw) && byId.has(id) && scene.id !== id)
        cfg.links.push({
          a: scene.id,
          b: id,
          yaw: l.yaw,
          pitch: (l as { pitch?: number }).pitch,
          target: target != null && Number.isFinite(target) ? target : undefined,
        });
    }
  if (typeof Worker === "undefined")
    throw Error("Ky shfletues nuk mbështet rindërtimin. Hape panelin në një shfletues të përditësuar.");
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
  const engine = {
    runtime: new URL("./engine/ort.wasm.min.mjs", import.meta.url).href,
    module: new URL("./engine/ort-wasm-simd-threaded.mjs", import.meta.url).href,
    wasm: new URL("./engine/ort-wasm-simd-threaded.wasm", import.meta.url).href,
    weights: new URL("./engine/depth-v2-q8.bin", import.meta.url).href,
    size:
      memory <= 2 || navigator.hardwareConcurrency <= 2
        ? 196
        : memory >= 4 && navigator.hardwareConcurrency >= 4
          ? 322
          : 252,
  };
  let current = "";
  const worker = new Worker(new URL("./auto.worker.ts", import.meta.url), { type: "module" });
  function request<T>(body: unknown, transfer: Transferable[] = []): Promise<T> {
    check(signal);
    return new Promise((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      function arm() {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          cleanup();
          worker.terminate();
          reject(
            Error("Analiza 3D zgjati shumë. Kontrollo lidhjen ose përdor një pajisje me më shumë memorie."),
          );
        }, 120000);
      }
      const cleanup = () => {
        clearTimeout(timeout);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        signal.removeEventListener("abort", cancel);
      };
      function cancel() {
        cleanup();
        worker.terminate();
        reject(stop());
      }
      signal.addEventListener("abort", cancel, { once: true });
      worker.onmessage = ({ data }) => {
        arm();
        if (data.face) {
          report(current + " · Pamja " + data.face + "/4");
          return;
        }
        if (data.step != null) {
          report("Po lidh pamjet · " + (1 + data.step) + "/" + data.total);
          return;
        }
        cleanup();
        if (data.error) reject(Error(data.error));
        else resolve(data.value as T);
      };
      worker.onerror = worker.onmessageerror = () => {
        cleanup();
        reject(Error("Analiza 3D nuk u hap. Rifresko faqen dhe provo përsëri."));
      };
      arm();
      try {
        worker.postMessage(body, transfer);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
  async function read(scene: MapScene, refill = false) {
    check(signal);
    const width = 768,
      canvas = await panorama(scene, width, signal);
    check(signal);
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, width, width / 2).data;
    canvas.width = canvas.height = 1;
    let h1 = 5381,
      h2 = 19;
    for (let i = 0; i < pixels.length; i += 4) {
      h1 = Math.imul(33, h1) ^ (pixels[i] + (pixels[i + 1] << 8));
      h2 = Math.imul(65599, h2) ^ pixels[i + 2];
    }
    const key = [h1, h2, engine.size].join("/");
    const result = await request<{ accepted: boolean; prediction?: Patches }>(
      {
        type: refill ? "refill" : "scan",
        engine,
        prediction: p.memo.get(key),
        frame: { id: scene.id, floor: plan.pins[scene.id]?.floor ?? cfg.floors[0], width, pixels },
      },
      [pixels.buffer],
    );
    if (result.prediction) {
      p.memo.set(key, result.prediction);
      if (p.memo.size > (memory <= 2 ? 24 : 72)) p.memo.delete(p.memo.keys().next().value!);
    }
    return result;
  }
  try {
    let found = 0;
    for (const [i, s] of scenes.entries()) {
      current = "Po analizoj panoramat · " + (i + 1) + "/" + count;
      report(current);
      try {
        const r = await read(s);

        found += Number(r.accepted);
      } catch (e) {
        check(signal);
        if (e instanceof Error && e.message.startsWith("Analiza")) throw e;
        throw Error("Skena " + (i + 1) + " nuk u lexua. Kontrollo foton 360° 2:1, preview.webp dhe CORS.");
      }
    }
    if (!found)
      throw Error(
        "Nuk u dalluan kufijtë e dhomave. Provo një panoramë të niveluar ku shihen muret dhe tavani.",
      );
    const { jobs } = await request<{ jobs: { a: number; b?: number }[] }>({ type: "layout", config: cfg });
    for (const [i, { a, b }] of jobs.entries()) {
      current = "Thellësia 3D · " + (i + 1) + "/" + jobs.length;
      report(current);
      for (let attempt = 0; attempt < 3; attempt++) {
        const { missing } = await request<{ missing?: number[] }>({ type: "depth", a, b, engine });
        if (!missing?.length) break;
        for (const id of missing) await read(byId.get(id)!, true);
      }
    }
    const model = await request<Model>({ type: "done" });
    if (!model.levels.length) throw Error("Nuk u verifikua asnjë hapësirë 3D.");
    if (model.levels.some(l => l.rooms.length > 256)) throw Error("Modeli tejkalon 256 dhoma për kat.");
    if (JSON.stringify(model).length > 11900000)
      throw Error("Modeli 3D tejkalon kufirin e ruajtjes. Ndaje turin në pjesë më të vogla.");
    return model;
  } finally {
    worker.terminate();
  }
}

export async function buildAuto(p: BuildParams, signal: AbortSignal, report: Report, beforeSave: () => void) {
  check(signal);
  const { plan, client, owner, enable, stamp } = p;
  const active = plan.auto3d;
  let model: Model | null = null;
  if (
    enable &&
    p.scenes.length &&
    !(
      active?.key &&
      active.stamp === stamp &&
      !active.unavailable &&
      active.owner === owner &&
      active.client === client
    )
  ) {
    model = await analyse(p, signal, report);
    if (model.unavailable && (!model.stereo || !!active?.key))
      throw Error(
        "Nuk u hap motori i thellësisë. Kontrollo skedarët te engine dhe rifresko faqen. Modeli i ruajtur nuk ndryshoi.",
      );
    if (active?.key && active.detail && !Object.keys(model.detail).length)
      throw Error("Nuk u verifikua thellësia e mjaftueshme për përditësimin. Modeli i ruajtur nuk ndryshoi.");
  }
  check(signal);
  const rev = uuid();
  const blank: Auto3D = {
    v: 1,
    owner,
    client,
    enabled: enable,
    stamp,
    key: "",
    rooms: 0,
    used: 0,
    detail: 0,
    separate: 0,
  };
  const auto3d: Auto3D = model
    ? {
        ...blank,
        key: uuid(),
        rooms: model.levels.reduce((n, l) => n + l.rooms.length, 0),
        used: model.used,
        detail: Object.keys(model.detail).length - Object.keys(model.partners).length,
        separate: model.separate,
        ai: model.ai,
        stereo: model.stereo,
        unavailable: model.unavailable,
      }
    : active && (!enable || p.scenes.length)
      ? { ...active, enabled: enable }
      : blank;
  const next: Plan = { ...plan, auto3d, rev };
  // Preserve revision checking even while an image import or another editor
  // changes the same tour. Cancellation is allowed up to the atomic write.
  beforeSave();
  const { data, error } = await supabase.rpc("aura_save_auto3d_v1", {
    p_client: client,
    p_owner: owner,
    p_previous: plan.rev,
    p_plan: next,
    p_payload: model,
  });
  if (error)
    throw Error(
      ["PGRST202", "42883", "42P01"].includes(error.code)
        ? "Ekzekuto 01_Auraks_AutoBuild_3D.sql në Supabase dhe rifresko faqen."
        : "Ruajtja e Dollhouse dështoi. Kontrollo lidhjen dhe lejet e adminit.",
    );
  if (data !== true)
    throw Error("Plani ka ndryshuar ose mungon leja e ruajtjes. Rifresko faqen para se të vazhdosh.");
  return next;
}
