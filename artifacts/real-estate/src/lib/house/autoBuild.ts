import { registration, type Registration } from "./capture";
import { bakeSurfaces } from "./surfaces";
import type { MapScene, Plan, Auto3D } from "../auraPlan";
import { packDrawing } from "./planDrawing";
import type { Model, LayoutInput } from "./assemble";
import { panorama } from "./media";
import { supabase } from "../supabase";

import type { Patches } from "./inference";
export type Memo = Map<string, Patches>;
export type Progress = { flat: number; volume: number };
export type BuildParams = {
  roomSets: number[][];
  map?: boolean;
  force?: boolean;
  photoOnly?: boolean;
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

function detailCount(model: Model) {
  return model.levels.reduce(
    (total, l) =>
      total +
      l.rooms.filter(
        r =>
          model.detail[r.scene] ||
          model.atlases?.[r.scene]?.blocks.length ||
          model.atlases?.[r.scene]?.relief ||
          model.atlases?.[r.scene]?.mesh,
      ).length,
    0,
  );
}

async function analyse(
  p: BuildParams,
  signal: AbortSignal,
  report: Report,
  devices: Set<"gpu" | "cpu">,
): Promise<Model> {
  const { plan, scenes } = p;
  const count = scenes.length;
  report(p.photoOnly ? "Po rindërtoj nga panoramat…" : "Po kontrolloj skenat e tour.json…");
  // A calibrated tour normally keeps its authored layout. Only the
  // editor's explicit photo-only choice bypasses the embedded guide.
  const guide = p.photoOnly ? null : await registration(p, signal);
  check(signal);
  if (p.enable && !guide && p.photoOnly === false && plan.auto3d?.build?.photoOnly === true) {
    throw Error("Nuk u gjet kalibrim i vlefshëm në tour.json. Modeli i ruajtur mbetet aktiv.");
  }
  if (guide) {
    report("U verifikuan pozicionet e kalibruara · " + count + "/" + count);
    p.progress?.({ flat: 97, volume: 10 });
    if (p.enable) await bakeSurfaces(p, guide, signal, report, true);
    if (JSON.stringify(guide.model).length > 11900000) throw Error("Modeli tejkalon kufirin e ruajtjes.");
    return guide.model;
  }
  const cfg: LayoutInput = {
    roomSets: p.roomSets,
    floors: plan.floors.map(f => f.id),
    pins: plan.pins,
    links: [],
  };

  const countByFloor = new Map<string, number>();
  for (const s of scenes) {
    const floor = plan.pins[s.id]?.floor ?? cfg.floors[0];
    countByFloor.set(floor, (countByFloor.get(floor) ?? 0) + 1);
  }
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
  const depthStep = (part: number) => update(97, 74 + (5 * (jobIndex + part)) / jobsTotal);
  let device = "";
  const status = (message: string) => report(message + device);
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
        if (data.stereoDevice === "gpu" || data.stereoDevice === "cpu") {
          devices.add(data.stereoDevice);
          device = data.stereoDevice === "gpu" ? " · Krahasimi 3D me GPU lokale" : " · Krahasimi 3D me CPU";
          status(current);
          return;
        }
        if (data.face) {
          photo(0.1 + 0.2 * data.face);
          report(current + " · Pamja " + data.face + "/4");
          return;
        }
        if (data.depthPart != null) {
          depthStep(data.depthPart);
          if (data.depthPart === 0.06) status(current + " · Përputhja mes fotove");
          if (data.depthPart === 0.8) status(current + " · Ndërtimi i vëllimit");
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
    const width = 768,
      canvas = await panorama(scene, width, signal, false, !!p.force && !refill);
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
    const key = [h1, h2, engine.size].join("/");
    const floor = plan.pins[scene.id]?.floor ?? cfg.floors[0];
    const n = countByFloor.get(floor) ?? 0;
    const result = await request<{ accepted: boolean; prediction?: Patches }>(
      {
        type: refill ? "refill" : "scan",
        engine,
        prediction: p.force ? undefined : p.memo.get(key),
        flat: !p.enable,
        survey: n >= 3 && n <= 24,
        frame: { id: scene.id, floor, width, pixels },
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

        if (!r.accepted && grouped.has(s.id))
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
        depthStep(1);
      }
    const built = await request<Registration>({ type: "done" });
    worker.terminate();
    const { model } = built;
    if (p.enable && Object.keys(built.objects).length) {
      try {
        await bakeSurfaces(p, built, signal, status, false);
      } catch {
        check(signal);
        if (Object.keys(built.relief ?? {}).length)
          throw Error(
            "Nuk u përfunduan teksturat e hapësirës. Provo përsëri pa e zëvendësuar modelin ekzistues.",
          );
        report("U përdor modeli i thellësisë pa teksturat shtesë.");
      }
    }
    if (
      Object.keys(built.relief ?? {}).some(id => !model.atlases?.[id]?.relief && !model.atlases?.[id]?.mesh)
    )
      throw Error("Modeli 3D i tejkalon përmasat e lejuara për ruajtje.");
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
  const devices = new Set<"gpu" | "cpu">();
  const photoOnly = p.photoOnly ?? (old?.build?.v === 1 && old.build.photoOnly === true);
  const flat = p.map ?? old?.sheet?.enabled ?? false;
  const hasPhotos = p.scenes.length > 0;
  const needVolume = !!(
    enable &&
    hasPhotos &&
    (p.force || photoOnly !== !!old?.build?.photoOnly || !old?.key || old.stamp !== stamp || old.unavailable)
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
    layout = await analyse({ ...p, enable: needVolume, photoOnly }, signal, report, devices);
    if (layout.unavailable && (!layout.stereo || !!old?.key || !needVolume))
      throw Error(
        "Nuk u hap motori i thellësisë. Kontrollo skedarët te engine dhe rifresko faqen. Modeli i ruajtur nuk ndryshoi.",
      );
    if (needVolume) {
      model = layout;
      if (!old?.r2 && old?.key && old.detail && !detailCount(model))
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
        build: {
          v: 1,
          at: Date.now(),
          backend:
            devices.size > 1 ? "fallback" : devices.has("gpu") ? "gpu" : devices.has("cpu") ? "cpu" : "none",
          meshRooms: Object.values(model.atlases ?? {}).filter(a => !!a.mesh).length,
          ...(photoOnly ? { photoOnly: true } : {}),
        },
        ...(model.calibrated ? { calibrated: true } : {}),
        rooms: model.levels.reduce((n, l) => n + l.rooms.length, 0),
        used: model.used,
        detail: detailCount(model),
        separate: model.separate,
        ai: model.ai,
        stereo: model.stereo,
        ...(model.unavailable ? { unavailable: true } : {}),
      }
    : old && hasPhotos
      ? { ...old, enabled: enable }
      : blank;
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
      ...(layout.passages?.length ? { passages: layout.passages } : {}),
      rooms: layout.levels.reduce((n, l) => n + l.rooms.length, 0),
      used: layout.used,
      parts: layout.separate,
    };
  } else if (flat && old?.sheet?.data && hasPhotos) auto3d.sheet = { ...old.sheet, enabled: true };
  else auto3d.sheet = { v: 1, enabled: flat, stamp, rooms: 0, used: 0, parts: 0 };
  const next: Plan = { ...plan, auto3d, rev };
  check(signal);
  p.progress?.({ flat: 99, volume: 99 });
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
