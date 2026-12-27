import type { MapScene, Plan, Auto3D } from "../auraPlan";
import { packDrawing } from "./planDrawing";
import type { Model, LayoutInput } from "./assemble";
import { r2Panorama, scanWidth, type InputKind } from "./r2Panorama";
import { panorama } from "./media";
import { supabase } from "../supabase";

import type { Patches } from "./inference";
export type Memo = Map<string, Patches>;
export type Progress = { flat: number; volume: number };
export type BuildParams = {
  r2?: boolean;
  review?: (next: Plan, model: Model) => Promise<void>;
  roomSets: number[][];
  map?: boolean;
  force?: boolean;
  progress?: (value: Progress) => void;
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
  const sources = new Map<number, InputKind>();
  const cfg: LayoutInput = {
    r2: p.r2,
    roomSets: p.roomSets,
    floors: plan.floors.map(f => f.id),
    pins: plan.pins,
    links: [],
  };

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
  // Stage weights describe completed work, not elapsed time. A save
  // acknowledgement is the only event that can reach 100%.
  let current = "",
    scanIndex = 0,
    jobIndex = 0,
    jobsTotal = 1,
    scanning = true;
  const update = (flat: number, volume: number) =>
    p.progress?.({ flat: Math.floor(flat), volume: Math.floor(volume) });
  const photo = (part: number) => {
    if (scanning) update((82 * (scanIndex + part)) / count, (63 * (scanIndex + part)) / count);
  };
  const depthStep = (part: number) => update(97, 74 + (23 * (jobIndex + part)) / jobsTotal);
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
            Error(
              "Analiza e fotove zgjati shumë. Kontrollo lidhjen ose përdor një pajisje me më shumë memorie.",
            ),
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
          photo(0.1 + 0.2 * data.face);
          report(current + " · Pamja " + data.face + "/4");
          return;
        }
        if (data.depthPart != null) {
          depthStep(data.depthPart);
          return;
        }
        if (data.step != null) {
          const part = (data.step + 1) / data.total;
          update(82 + 12 * part, 63 + 10 * part);
          report("Po lidh pamjet · " + (1 + data.step) + "/" + data.total);
          return;
        }
        cleanup();
        if (data.error) reject(Error(data.error));
        else resolve(data.value as T);
      };
      worker.onerror = worker.onmessageerror = () => {
        cleanup();
        reject(Error("Analiza e fotove nuk u hap. Rifresko faqen dhe provo përsëri."));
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
    const width = p.r2 ? scanWidth : 768;
    let canvas: HTMLCanvasElement;
    if (p.r2) {
      const input = await r2Panorama(scene, signal, !!p.force && !refill, sources.get(scene.id));
      sources.set(scene.id, input.kind);
      canvas = input.canvas;
      if (!refill) {
        current += input.kind === "tiles" ? " · Tiles të bashkuara" : " · Origjinali";
        report(current);
      }
    } else canvas = await panorama(scene, width, signal, false, !!p.force && !refill);
    check(signal);
    if (!refill) photo(0.1);
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, width, width / 2).data;
    canvas.width = canvas.height = 1;
    let h1 = 5381,
      h2 = 19;
    for (let i = 0; i < pixels.length; i += 4) {
      h1 = Math.imul(33, h1) ^ (pixels[i] + (pixels[i + 1] << 8));
      h2 = Math.imul(65599, h2) ^ pixels[i + 2];
    }
    const key = [h1, h2, width, engine.size].join("/");
    const result = await request<{ accepted: boolean; prediction?: Patches }>(
      {
        type: refill ? "refill" : "scan",
        engine,
        prediction: p.force ? undefined : p.memo.get(key),
        flat: !p.enable,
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
    const grouped = new Set(p.roomSets.flat());
    let found = 0;
    for (const [i, s] of scenes.entries()) {
      scanIndex = i;
      current = "Po analizoj panoramat · " + (i + 1) + "/" + count;
      report(current);
      try {
        const r = await read(s);

        if (!r.accepted && (p.r2 || grouped.has(s.id)))
          throw Error(
            "Analiza e pikës " +
              (i + 1) +
              " nuk dha një panoramë të vlefshme. Kontrollo foton dhe provo përsëri.",
          );
        found += Number(r.accepted);
        photo(1);
      } catch (e) {
        check(signal);
        if (e instanceof Error && e.message.startsWith("Analiza")) throw e;
        if (p.r2)
          throw Error(
            "Nuk u lexua panorama " +
              (i + 1) +
              " nga R2. Kontrollo origjinalin 2:1 ose manifestin dhe të gjitha tiles, si dhe CORS. Versioni i ruajtur nuk ndryshoi.",
          );
        throw Error("Skena " + (i + 1) + " nuk u lexua. Kontrollo foton 360° 2:1, preview.webp dhe CORS.");
      }
    }
    if (!found)
      throw Error(
        "Nuk u dalluan kufijtë e dhomave. Provo një panoramë të niveluar ku shihen muret dhe tavani.",
      );
    scanning = false;
    report("Po bashkoj panoramat e së njëjtës hapësirë…");
    const { jobs } = await request<{ jobs: { a: number; b?: number }[] }>({ type: "layout", config: cfg });
    jobsTotal = Math.max(1, jobs.length);
    update(97, 74);
    if (p.enable)
      for (const [i, { a, b }] of jobs.entries()) {
        jobIndex = i;
        current = "Thellësia 3D · " + (i + 1) + "/" + jobs.length;
        report(current);
        for (let attempt = 0; attempt < 3; attempt++) {
          const { missing } = await request<{ missing?: number[] }>({ type: "depth", a, b, engine });
          if (!missing?.length) break;
          if (attempt === 2) throw Error("Nuk u lexuan të gjitha pamjet për thellësinë.");
          for (const id of missing) await read(byId.get(id)!, true);
        }
        if (p.r2) {
          current = "Po përgatis sipërfaqet 3D · " + (i + 1) + "/" + jobs.length;
          report(current);
          let ready = false;
          for (let attempt = 0; attempt <= count; attempt++) {
            const result = await request<{ missing?: number }>({ type: "paint", a });
            if (result.missing == null) {
              ready = true;
              break;
            }
            const scene = byId.get(result.missing);
            if (!scene) break;
            await read(scene, true);
          }
          if (!ready) throw Error("Mungojnë pamjet e dhomës " + (i + 1) + ".");
        }
        depthStep(1);
      }
    const model = await request<Model>({ type: "done" });
    if (p.r2) {
      if (model.used !== count || sources.size !== count || scenes.some(s => !model.pins[s.id]))
        throw Error("Nuk u pozicionuan të gjitha panoramat. Kontrollo lidhjet ose grupimin e dhomave.");
      if (p.enable && model.levels.some(l => l.rooms.some(r => !model.atlases?.[r.scene])))
        throw Error("Mungojnë sipërfaqet për një dhomë.");
      const originals = [...sources.values()].filter(t => t === "original").length;
      model.sources = { originals, tiled: count - originals };
    }
    for (const ids of p.roomSets) {
      if (ids.some(id => !model.pins[id]))
        throw Error("Nuk u vendosën të gjitha pikat e dhomës. Ruajtja u ndal.");
    }
    if (!model.levels.length) throw Error("Nuk u verifikua asnjë hapësirë.");
    if (model.levels.length > 100) throw Error("Mund të ruhen deri në 100 kate në një tur.");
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
  const same = active?.owner === owner && active.client === client;
  const old = same ? active : undefined;
  const flat = p.map ?? old?.sheet?.enabled ?? false;
  const hasPhotos = p.scenes.length > 0;
  const needVolume = !!(
    enable &&
    hasPhotos &&
    (p.force || !old?.key || old.stamp !== stamp || old.unavailable)
  );
  const needSheet = !!(
    flat &&
    hasPhotos &&
    (p.force || !old?.sheet?.data || old.sheet.stamp !== stamp || needVolume)
  );
  let model: Model | null = null;
  let layout: Model | undefined;
  // When 3D was previously published, reuse the exact same floor geometry.
  // This request is restricted to the editor. It never runs in the public map.
  if (needSheet && !needVolume && !p.force && old?.enabled && old.key && old.stamp === stamp) {
    report("Po lexoj konturet e ruajtura…");
    const { data, error } = await supabase
      .rpc("aura_load_auto3d_v1", {
        p_key: old.key,
        p_owner: owner,
        p_client: client,
        p_token: null,
      })
      .abortSignal(signal);
    check(signal);
    if (
      !error &&
      data?.v === 1 &&
      data.pins &&
      Array.isArray(data.levels) &&
      data.levels.length &&
      data.sections &&
      data.used === old.used
    ) {
      layout = data as Model;
      p.progress?.({ flat: 95, volume: 97 });
    }
  }
  if (needVolume || (needSheet && !layout)) {
    layout = await analyse({ ...p, enable: needVolume }, signal, report);
    if (layout.unavailable && (!layout.stereo || !!old?.key || !needVolume))
      throw Error(
        "Nuk u hap motori i thellësisë. Kontrollo skedarët te engine dhe rifresko faqen. Modeli i ruajtur nuk ndryshoi.",
      );
    if (needVolume) {
      model = layout;
      if (!p.r2 && !old?.r2 && old?.key && old.detail && !Object.keys(model.detail).length)
        throw Error(
          "Nuk u verifikua thellësia e mjaftueshme për përditësimin. Modeli i ruajtur nuk ndryshoi.",
        );
    }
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
        detail: model.atlases
          ? Object.keys(model.atlases).length
          : Object.keys(model.detail).length - Object.keys(model.partners).length,
        separate: model.separate,
        ai: model.ai,
        stereo: model.stereo,
        unavailable: model.unavailable,
      }
    : old && hasPhotos
      ? { ...old, enabled: enable }
      : blank;
  if (p.r2 && hasPhotos && layout?.sources) auto3d.r2 = layout.sources;
  else if (!p.r2 || !hasPhotos) delete auto3d.r2;
  if (p.roomSets.length) auto3d.roomSets = p.roomSets;
  else delete auto3d.roomSets;
  if (layout) auto3d.approximate = layout.approximate?.length ?? 0;
  if (!enable && (old?.legacyHouse || (!old && plan.house?.enabled))) auto3d.legacyHouse = true;
  if (needSheet && layout) {
    report("Po përgatis planin vektorial…");
    auto3d.sheet = {
      v: 1,
      enabled: true,
      stamp,
      data: packDrawing(layout),
      rooms: layout.levels.reduce((n, l) => n + l.rooms.length, 0),
      used: layout.used,
      parts: layout.separate,
    };
  } else if (flat && old?.sheet?.data && hasPhotos) auto3d.sheet = { ...old.sheet, enabled: true };
  else auto3d.sheet = { v: 1, enabled: flat, stamp, rooms: 0, used: 0, parts: 0 };
  const next: Plan = { ...plan, auto3d, rev };
  check(signal);
  p.progress?.({ flat: 99, volume: 99 });
  if (p.review && model) {
    report("Kontrollo planin dhe modelin para ruajtjes.");
    await p.review(next, model);
    check(signal);
  }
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
        : "Ruajtja dështoi. Kontrollo lidhjen dhe lejet e adminit.",
    );
  if (data !== true)
    throw Error("Plani ka ndryshuar ose mungon leja e ruajtjes. Rifresko faqen para se të vazhdosh.");
  p.progress?.({ flat: 100, volume: 100 });
  return next;
}
