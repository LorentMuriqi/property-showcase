/** Plan coordinates are percentages of the actual image, not the containing panel.
 * A bearing is clockwise from image up. Panorama yaw/pitch stay in PSV radians. */
export type Floor = { id: string; name: string; image: string };
export type Pin = { floor: string; x: number; y: number; offset: number | null };
export type Sheet = {
  passages?: [number, number][];
  v: 1;
  enabled: boolean;
  stamp: string;
  data?: string;
  rooms: number;
  used: number;
  parts: number;
};
export type Auto3D = {
  // Optional production receipt, tied to this model's key. Older tours
  // remain readable and are only replaced by an explicit rebuild.
  build?: {
    v: 1;
    at: number;
    backend: "gpu" | "cpu" | "fallback" | "none";
    meshRooms: number;
    photoOnly?: boolean;
  };
  calibrated?: boolean;
  r2?: { originals: number; tiled: number };
  roomSets?: number[][];
  approximate?: number;
  sheet?: Sheet;
  legacyHouse?: boolean;
  v: 1;
  enabled: boolean;
  owner: string;
  client: boolean;
  key: string;
  stamp: string;
  rooms: number;
  used: number;
  separate: number;
  detail: number;
  ai?: number;
  stereo?: number;
  unavailable?: boolean;
};
export type Plan = {
  auto3d?: Auto3D;
  house?: import("./house/geometry").House;
  v: 1;
  rev: string;
  floors: Floor[];
  pins: Record<string, Pin>;
};
export type MapScene = {
  id: number;
  title: string;
  imageUrl?: string;
  thumbnailUrl?: string | null;
  positionX?: number | null;
  positionY?: number | null;
  initialYaw?: number | null;
  hotspots: readonly { yaw: number; toSceneId?: number; to_scene_id?: number | null }[];
};
export type SharedView = { scene: number; yaw: number; pitch: number; zoom: number };
const keyPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const valid = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
export const degrees = (r: number) => (r * 180) / Math.PI;
export const wrap = (d: number) => ((d % 360) + 360) % 360;
export const validPlanImage = (url: string) => {
  if (url === "") return true;
  if (url.length > 4096 || !/^https:\/\//i.test(url)) return false;
  try {
    const u = new URL(url);
    return !!u.hostname && !u.username && !u.password;
  } catch {
    return false;
  }
};

export function initialPlan(scenes: readonly MapScene[]): Plan {
  const pins: Plan["pins"] = {};
  for (const s of scenes) {
    if (s.positionX == null || s.positionY == null) continue;
    const x = Number(s.positionX),
      y = Number(s.positionY);
    if (valid(x, 0, 100) && valid(y, 0, 100)) pins[s.id] = { x, y, floor: "base", offset: null };
  }
  return { v: 1, rev: "", floors: [{ id: "base", name: "Kati përdhes", image: "" }], pins };
}

export function readPlan(value: unknown, scenes: readonly MapScene[]): Plan | null {
  const p = value as Partial<Plan> | null;
  if (
    !p ||
    p.v !== 1 ||
    typeof p.rev !== "string" ||
    !keyPattern.test(p.rev) ||
    !Array.isArray(p.floors) ||
    !p.floors.length ||
    !p.pins ||
    typeof p.pins !== "object" ||
    Array.isArray(p.pins)
  )
    return null;
  const ids = new Set<string>(),
    floors: Floor[] = [];
  for (const f of p.floors) {
    if (
      !f ||
      typeof f.id !== "string" ||
      !keyPattern.test(f.id) ||
      ids.has(f.id) ||
      typeof f.name !== "string" ||
      !f.name.trim() ||
      f.name.length > 60 ||
      typeof f.image !== "string" ||
      !validPlanImage(f.image)
    )
      return null;
    ids.add(f.id);
    floors.push({ id: f.id, name: f.name.trim(), image: f.image });
  }
  const pins: Plan["pins"] = {};
  // Deleted scenes are ignored. A plan can never introduce a scene or panorama URL.
  for (const scene of scenes) {
    const pin = p.pins[scene.id];
    if (pin === undefined) continue;
    if (
      !pin ||
      !ids.has(pin.floor) ||
      !valid(pin.x, 0, 100) ||
      !valid(pin.y, 0, 100) ||
      !(pin.offset === null || valid(pin.offset, 0, 360))
    )
      return null;
    pins[scene.id] = { x: pin.x, y: pin.y, floor: pin.floor, offset: pin.offset };
  }
  const a = p.auto3d;
  if (
    a !== undefined &&
    (!a ||
      a.v !== 1 ||
      typeof a.enabled !== "boolean" ||
      typeof a.client !== "boolean" ||
      typeof a.owner !== "string" ||
      typeof a.stamp !== "string" ||
      typeof a.key !== "string" ||
      (a.key !== "" && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(a.key)) ||
      (a.unavailable !== undefined && typeof a.unavailable !== "boolean") ||
      ![a.rooms, a.used, a.separate, a.detail, a.ai ?? 0, a.stereo ?? 0].every(
        n => Number.isSafeInteger(n) && n >= 0,
      ))
  )
    return null;
  const sheet = a?.sheet;
  const validSheet =
    sheet?.v === 1 &&
    typeof sheet.enabled === "boolean" &&
    typeof sheet.stamp === "string" &&
    (sheet.data === undefined || (typeof sheet.data === "string" && sheet.data.length <= 340000)) &&
    [sheet.rooms, sheet.used, sheet.parts].every(n => Number.isSafeInteger(n) && n >= 0);
  const flag = a && sheet !== undefined && !validSheet ? { ...a, sheet: undefined } : a;
  return {
    v: 1,
    rev: p.rev,
    floors,
    pins,
    ...(flag ? { auto3d: flag } : {}),
    ...(p.house && typeof p.house === "object" ? { house: p.house } : {}),
  };
}

export function bearing(a: { x: number; y: number }, b: { x: number; y: number }, ratio: number) {
  return wrap(degrees(Math.atan2((b.x - a.x) * ratio, a.y - b.y)));
}

/** Prefer manual registration. Estimate only from distinct same-floor neighbours
 * with a consistent circular mean. Never infer north from a staircase. */
export function radarOffset(scene: MapScene, plan: Plan, ratio: number): number | null {
  const origin = plan.pins[scene.id];
  if (!origin) return null;
  if (origin.offset !== null) return origin.offset;
  let sin = 0,
    cos = 0,
    total = 0;
  for (const link of scene.hotspots) {
    const dest = plan.pins[Number(link.toSceneId ?? link.to_scene_id)];
    if (!dest || dest.floor !== origin.floor || !Number.isFinite(link.yaw)) continue;
    const span = Math.hypot((dest.x - origin.x) * ratio, dest.y - origin.y);
    if (span < 0.5) continue;
    const angle = (bearing(origin, dest, ratio) * Math.PI) / 180 - link.yaw;
    const weight = Math.min(span, 30);
    sin += Math.sin(angle) * weight;
    cos += Math.cos(angle) * weight;
    total += weight;
  }
  return !total || Math.hypot(sin, cos) < total * 0.6 ? null : wrap(degrees(Math.atan2(sin, cos)));
}

export function readSharedView(hash: string): SharedView | null {
  if (!hash.startsWith("#aura=1&") || hash.length > 300) return null;
  const q = new URLSearchParams(hash.slice(1));
  const values = ["scene", "yaw", "pitch", "zoom"].map(k => {
    const raw = q.get(k);
    return raw && q.getAll(k).length === 1 && /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  });
  const [scene, yaw, pitch, zoom] = values;
  if (
    !Number.isSafeInteger(scene) ||
    scene <= 0 ||
    !valid(yaw, -2 * Math.PI, 2 * Math.PI) ||
    !valid(pitch, -Math.PI / 2, Math.PI / 2) ||
    !valid(zoom, 0, 100)
  )
    return null;
  return { scene, yaw, pitch, zoom };
}

// Use the canonical public route. Never copy an admin URL, embed prefix or query.
export function shareAddress(base: string, view: SharedView): string {
  const u = new URL(base, window.location.origin);
  if (u.origin !== window.location.origin || !/^\/(?:client-tour|tour)\/[^/]+\/?$/.test(u.pathname)) {
    throw new Error("Adresa e turit mungon.");
  }
  const fixed = (v: number, limit: number) => {
    const n = v.toFixed(10);
    return Math.abs(Number(n)) > limit ? String(Math.sign(v) * limit) : n;
  };
  u.search = "";
  u.hash = new URLSearchParams({
    aura: "1",
    scene: String(view.scene),
    yaw: fixed(view.yaw, 2 * Math.PI),
    pitch: fixed(view.pitch, Math.PI / 2),
    zoom: view.zoom.toFixed(6),
  }).toString();
  return u.href;
}
