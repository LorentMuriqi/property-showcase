import { getAuraManifestUrl, parseAuraManifest, resolveAuraPanorama } from "../auraTileAssets";
import { parseTourCatalog, tourImageKey } from "../tourImport";
import type { BuildParams } from "./autoBuild";
import type { Model } from "./assemble";
import { validBlock, type Block } from "./atlas";
import { covers, finite, overlaps, validLevel, validPolygon, type Level, type XY } from "./geometry";
import { asset, panorama, picture } from "./media";
import type { MapScene } from "../auraPlan";

export type Registration = {
  refineSurfaces?: boolean;
  relief?: Record<string, import("./atlas").Relief>;
  volumes?: Record<string, import("./volume").Volume>;
  ranges?: Record<string, Float32Array>;
  model: Model;
  objects: Record<string, Block[]>;
};
type Guide = {
  refineSurfaces?: boolean;
  passages?: [string, string][];
  version: number;
  eye: number;
  height: number;
  poses: { key: string; at: [number, number, number]; source: string }[];
  rooms: { key: string; outline: XY[]; solids: Block[] }[];
};
function required(check: unknown): asserts check {
  if (!check) throw Error("Kontrollo kalibrimin dhe panoramat e tour.json.");
}
const json = async (url: string, signal: AbortSignal, limit: number) =>
  JSON.parse(await (await asset(url, signal, limit, true)).text()) as Record<string, unknown>;

// An optional, bounded registration for an entire capture set. Match by
// canonical manifest path AND the source identifiers, never by DB order/name.
// Catalog data cannot choose which files we fetch or introduce arbitrary URLs.
export async function registration(p: BuildParams, signal: AbortSignal): Promise<Registration | null> {
  const first = p.scenes[0]?.imageUrl;
  if (!first || !p.plan.floors.length) return null;
  let raw: Record<string, unknown>, catalog: string;
  const paths = new Map<number, string>();
  try {
    for (const s of p.scenes) {
      const manifest = getAuraManifestUrl(s.imageUrl ?? "");
      if (!manifest) return null;
      paths.set(s.id, manifest);
    }
    const u = new URL(paths.get(p.scenes[0].id)!);
    const file = new URL("../tour.json", u);
    file.search = u.search;
    catalog = file.href;
    if ([...paths.values()].some(t => new URL("../tour.json", t).href !== tourImageKey(catalog))) return null;
    const metadata = await resolveAuraPanorama(first);
    if (!metadata.tiled) return null;
    raw = await json(catalog, signal, 2097152);
  } catch (e) {
    if (signal.aborted) throw e;
    if (p.plan.auto3d?.calibrated && p.plan.auto3d.stamp === p.stamp)
      throw Error("Nuk u lexua tour.json. Modeli i kalibruar mbetet aktiv.");
    return null;
  }
  if (!raw.dollhouse) return null;
  const a = raw.dollhouse as Guide;
  const items = parseTourCatalog(raw, catalog);
  if (items.length !== p.scenes.length) return null;
  const floorIds = new Set(p.scenes.map(s => p.plan.pins[s.id]?.floor ?? p.plan.floors[0].id));
  if (floorIds.size !== 1) return null;
  const floor = [...floorIds][0];
  const byPath = new Map(items.map(item => [tourImageKey(item.manifestUrl), item]));
  const ids = new Map<string, number>();
  for (const [id, path] of paths) {
    const item = byPath.get(tourImageKey(path));
    if (!item || ids.has(item.key)) return null;
    ids.set(item.key, id);
  }
  required(
    a.version === 1 &&
      Array.isArray(a.poses) &&
      a.poses.length === ids.size &&
      Array.isArray(a.rooms) &&
      a.rooms.length &&
      a.rooms.length <= 256,
  );
  const loc = new Map<string, number[]>();
  for (const pose of a.poses) {
    const id = ids.get(pose?.key);
    required(
      id != null &&
        !loc.has(pose.key) &&
        Array.isArray(pose.at) &&
        pose.at.length === 3 &&
        pose.at.every(v => finite(v, -500, 500)),
    );
    const path = paths.get(id)!;
    required(pose.source === byPath.get(tourImageKey(path))!.sourceSha256);
    loc.set(pose.key, pose.at);
  }
  for (const r of a.rooms)
    required(
      ids.has(r?.key) &&
        Array.isArray(r.outline) &&
        r.outline.length <= 48 &&
        r.outline.every(t => Array.isArray(t) && t.length === 2 && t.every(n => finite(n, -500, 500))),
    );
  const vertices = a.rooms.flatMap(r => r.outline);
  const xs = vertices.map(t => t[0]),
    zs = vertices.map(t => t[1]);
  const left = Math.min(...xs) - 0.35,
    top = Math.min(...zs) - 0.35;
  const w = Math.max(...xs) - left + 0.35,
    h = Math.max(...zs) - top + 0.35;
  const pct = ([x, z]: number[]): XY => [((x - left) * 100) / w, ((z - top) * 100) / h];
  const level: Level = { floor, width: w, aspect: w / h, eye: a.eye, height: a.height, rooms: [] };
  required(validLevel(level));
  const model: Model = {
    v: 1,
    calibrated: true,
    levels: [level],
    pins: {},
    detail: {},
    partners: {},
    sections: {},
    ai: 0,
    stereo: 0,
    separate: 0,
    used: ids.size,
  };
  const objects: Registration["objects"] = {};
  for (const [key, at] of loc) {
    const [x, y] = pct(at);
    model.pins[ids.get(key)!] = { x, y, floor, offset: ((at[2] % 360) + 360) % 360 };
  }
  for (const r of a.rooms) {
    const scene = ids.get(r.key)!,
      polygon = r.outline.map(pct);
    const pin = model.pins[scene];
    required(
      !objects[scene] &&
        validPolygon(polygon) &&
        covers(polygon, pin.x, pin.y) &&
        level.rooms.every(t => !overlaps(t.polygon, polygon)) &&
        Array.isArray(r.solids) &&
        r.solids.length <= 72,
    );
    level.rooms.push({ scene, polygon });
    model.sections[scene] = 0;
    objects[scene] = r.solids.map(b => {
      required(validBlock(b, a.height));
      const [x, z, right, bottom, y, base, radius, rgb, mask] = b;
      for (const corner of [
        [x, z],
        [right, z],
        [right, bottom],
        [x, bottom],
        [(x + right) / 2, (z + bottom) / 2],
      ])
        required(covers(polygon, ...pct(corner)));
      const dx = left + w / 2,
        dz = top + h / 2;
      return [x - dx, z - dz, right - dx, bottom - dz, y, base, radius, rgb, mask];
    });
  }
  const roomOf = (id: number) =>
    level.rooms.find(r => covers(r.polygon, model.pins[id].x, model.pins[id].y))?.scene;
  for (const id of ids.values()) required(roomOf(id) != null);
  if (a.passages !== undefined) {
    required(Array.isArray(a.passages) && a.passages.length <= 256);
    model.passages = a.passages.map(pair => {
      required(Array.isArray(pair) && pair.length === 2);
      const from = ids.get(pair[0]),
        to = ids.get(pair[1]);
      required(from != null && to != null && roomOf(from) !== roomOf(to));
      return [from, to];
    });
  }
  if (p.roomSets.some(group => new Set(group.map(roomOf)).size > 1))
    throw Error("Grupimi manual bashkon hapësira të ndara në tour.json. Kontrollo grupimin e dhomave.");
  // Validate against the actual uploaded manifests too, including after a re-tile.
  for (let i = 0; i < p.scenes.length; i += 3)
    await Promise.all(
      p.scenes.slice(i, i + 3).map(async s => {
        const path = paths.get(s.id)!,
          row = byPath.get(tourImageKey(path))!;
        const meta = await json(path, signal, 131072);
        parseAuraManifest(meta, path, null);
        required(
          meta.sourceSha256 === row.sourceSha256 &&
            meta.originalWidth === row.width &&
            meta.originalHeight === row.height,
        );
      }),
    );
  return { model, objects, refineSurfaces: a.refineSurfaces === true };
}

// Decode one panorama at a time. A partial tile mosaic must never overwrite
// a complete preview. Only validated AURA manifest URLs can supply tiles.
export async function photoFrame(scene: MapScene, maxWidth: number, signal: AbortSignal, refresh: boolean) {
  const fallback = () => panorama(scene, Math.min(2048, maxWidth), signal, false, refresh);
  if (!scene.imageUrl || maxWidth <= 2048) return fallback();
  try {
    const meta = await resolveAuraPanorama(scene.imageUrl);
    const pano = meta.panorama;
    if (!meta.tiled || !("levels" in pano) || !Array.isArray(pano.levels)) return fallback();
    const levels = pano.levels;
    let idx = levels.length - 1;
    while (idx >= 0 && (levels[idx].width > maxWidth || levels[idx].cols * levels[idx].rows > 32)) idx--;
    if (idx < 0 || levels[idx].width <= 2048) return fallback();
    const { width, cols, rows } = levels[idx],
      step = width / cols;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = width / 2;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw Error();
    try {
      for (let k = 0; k < cols * rows; k += 3) {
        const results = await Promise.allSettled(
          Array.from({ length: Math.min(3, cols * rows - k) }, async (_, j) => {
            const x = (k + j) % cols,
              y = Math.floor((k + j) / cols);
            const url = pano.tileUrl(x, y, idx);
            if (!url || signal.aborted) throw Error();
            const tile = await picture(url, step, signal, false, refresh);
            try {
              if (tile.height !== step) throw Error();
              ctx.drawImage(tile, x * step, y * step);
            } finally {
              tile.width = tile.height = 1;
            }
          }),
        );
        if (results.some(r => r.status === "rejected")) throw Error();
      }
      return canvas;
    } catch (e) {
      canvas.width = canvas.height = 1;
      throw e;
    }
  } catch (e) {
    if (signal.aborted) throw e;
    return fallback();
  }
}
