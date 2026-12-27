import { radarOffset, validPlanImage, type Floor, type Plan, type MapScene } from "../auraPlan";

// Coordinates are relative to the uncropped floor drawing. Y increases toward
// the bottom of the drawing (+Z in the model). Elevation is the Three Y axis.
export type XY = [number, number];
export type Room = { scene: number; polygon: XY[]; depth?: string };
export type Level = {
  floor: string;
  aspect: number;
  width: number;
  height: number;
  eye: number;
  rooms: Room[];
};
export type House = { v: 1; enabled: boolean; levels: Level[] };
export type Camera = { x: number; z: number; y: number; offset: number };
export type Space = { id: number; camera: Camera; walls: XY[]; height: number };
export type Depth = { width: number; height: number; meters: Float32Array };
export const TAU = Math.PI * 2;
export const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(n, b));
export const finite = (v: unknown, a: number, b: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= a && v <= b;
export const blankLevel = (floor: Floor, aspect: number): Level => ({
  floor: floor.id,
  aspect,
  width: 12,
  height: 2.75,
  eye: 1.5,
  rooms: [],
});
export const area = (p: XY[]) =>
  p.reduce((s, [x, z], i) => {
    const b = p[(i + 1) % p.length];
    return s + x * b[1] - z * b[0];
  }, 0) / 2;
const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
function onEdge(a: XY, b: XY, p: XY) {
  return (
    Math.abs(cross(a, b, p)) < 1e-7 &&
    (p[0] - a[0]) * (p[0] - b[0]) <= 1e-7 &&
    (p[1] - a[1]) * (p[1] - b[1]) <= 1e-7
  );
}
function touches(a: XY, b: XY, c: XY, d: XY) {
  return (
    (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) ||
    onEdge(a, b, c) ||
    onEdge(a, b, d) ||
    onEdge(c, d, a) ||
    onEdge(c, d, b)
  );
}
export function inside(poly: XY[], x: number, z: number) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [a, b] = poly[i],
      [c, d] = poly[j];
    if (b > z !== d > z && x < ((c - a) * (z - b)) / (d - b) + a) hit = !hit;
  }
  return hit;
}
export function validPolygon(p: XY[]) {
  if (
    !Array.isArray(p) ||
    p.length < 3 ||
    p.length > 48 ||
    !p.every(a => Array.isArray(a) && a.length === 2 && a.every(t => finite(t, 0, 100))) ||
    Math.abs(area(p)) < 0.2
  )
    return false;
  for (let i = 0; i < p.length; i++) {
    const a = p[i],
      b = p[(i + 1) % p.length];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.02) return false;
    for (let j = i + 2; j < p.length; j++) {
      if (i === 0 && j === p.length - 1) continue;
      if (touches(a, b, p[j], p[(j + 1) % p.length])) return false;
    }
  }
  return true;
}
export function covers(p: XY[], x: number, z: number) {
  return inside(p, x, z) && !p.some((a, i) => onEdge(a, p[(i + 1) % p.length], [x, z]));
}
export function overlaps(a: XY[], b: XY[]) {
  // Shared edges and corners are allowed. Test the interior beside each edge
  // as well as proper intersections, including identical rectangles.
  for (const [p, q] of [
    [a, b],
    [b, a],
  ]) {
    const sign = Math.sign(area(p));
    for (let i = 0; i < p.length; i++) {
      const x = p[i],
        y = p[(i + 1) % p.length];
      const midX = (x[0] + y[0]) / 2 - (y[1] - x[1]) * 1e-5 * sign;
      const midY = (x[1] + y[1]) / 2 + (y[0] - x[0]) * 1e-5 * sign;
      if (covers(q, x[0], x[1]) || covers(q, midX, midY)) return true;
      for (let j = 0; j < q.length; j++) {
        const u = q[j],
          v = q[(j + 1) % q.length];
        if (cross(x, y, u) * cross(x, y, v) < 0 && cross(u, v, x) * cross(u, v, y) < 0) return true;
      }
    }
  }
  return false;
}
export const validLevel = (f: Level) =>
  finite(f.aspect, 0.05, 20) &&
  finite(f.width, 1, 500) &&
  finite(f.height, 1.5, 25) &&
  finite(f.eye, 0.2, Math.min(5, f.height - 0.1));
export function houseData(plan: Plan): House {
  const h = plan.house;
  const result: House = { v: 1, enabled: false, levels: [] };
  if (!h || h.v !== 1 || !Array.isArray(h.levels)) return result;
  result.enabled = h.enabled === true;
  const byFloor = new Map<string, Level>();
  for (const l of h.levels.slice(0, 100)) {
    if (!l || !validLevel(l) || !Array.isArray(l.rooms) || byFloor.has(l.floor)) continue;
    const seen = new Set<number>(),
      rooms: Room[] = [];
    for (const r of l.rooms.slice(0, 256)) {
      if (!r || !Number.isSafeInteger(r.scene) || seen.has(r.scene)) continue;
      const pin = plan.pins[r.scene];
      if (!pin || pin.floor !== l.floor || !validPolygon(r.polygon) || !covers(r.polygon, pin.x, pin.y))
        continue;
      const depth = typeof r.depth === "string" && validPlanImage(r.depth) ? r.depth : undefined;
      seen.add(r.scene);
      rooms.push({ scene: r.scene, polygon: r.polygon, ...(depth ? { depth } : {}) });
    }
    byFloor.set(l.floor, {
      floor: l.floor,
      aspect: l.aspect,
      width: l.width,
      height: l.height,
      eye: l.eye,
      rooms,
    });
  }
  for (const f of plan.floors) {
    const l = byFloor.get(f.id);
    if (l) result.levels.push(l);
  }
  return result;
}
export function metric([x, y]: XY, l: Level): XY {
  return [(x / 100 - 0.5) * l.width, ((y / 100 - 0.5) * l.width) / l.aspect];
}
export function camera(plan: Plan, l: Level, s: MapScene): Camera | null {
  const p = plan.pins[s.id];
  if (!p || p.floor !== l.floor) return null;
  const angle = radarOffset(s, plan, l.aspect);
  if (angle === null) return null;
  const [x, z] = metric([p.x, p.y], l);
  return { x, z, y: l.eye, offset: (angle * Math.PI) / 180 };
}
export function space(plan: Plan, l: Level, r: Room, s: MapScene): Space | null {
  const c = camera(plan, l, s);
  if (!c) return null;
  const walls = r.polygon.map(pt => metric(pt, l));
  if (area(walls) < 0) walls.reverse();
  return { id: s.id, camera: c, walls, height: l.height };
}
// Horizontal distance to the first wall along a clockwise bearing from plan up.
export function wallDistance(walls: XY[], c: Camera, bearing: number) {
  const dx = Math.sin(bearing),
    dz = -Math.cos(bearing);
  let nearest = Infinity;
  for (let i = 0; i < walls.length; i++) {
    const [ax, az] = walls[i],
      b = walls[(i + 1) % walls.length];
    const u = b[0] - ax,
      v = b[1] - az,
      den = dx * v - dz * u;
    if (Math.abs(den) < 1e-10) continue;
    const x = ax - c.x,
      z = az - c.z;
    const t = (x * v - z * u) / den,
      k = (x * dz - z * dx) / den;
    if (t > 0 && k >= -1e-7 && k <= 1 + 1e-7) nearest = Math.min(nearest, t);
  }
  return nearest;
}
// Radial distance along each equirectangular ray, in metres. Include ceiling
// in the depth product, but leave it off the cutaway model.
export function roomDepth(room: Space, width = 512): Depth {
  const height = width / 2,
    meters = new Float32Array(width * height),
    c = room.camera;
  const range = Array.from({ length: width }, (_, x) =>
    wallDistance(room.walls, c, ((x + 0.5) / width - 0.5) * TAU + c.offset),
  );
  for (let y = 0; y < height; y++) {
    const pitch = (0.5 - (y + 0.5) / height) * Math.PI;
    const cos = Math.cos(pitch),
      sin = Math.sin(pitch);
    const plane = sin > 0 ? (room.height - c.y) / sin : -c.y / sin;
    for (let x = 0; x < width; x++) {
      const r = Math.min(plane, range[x] / cos);
      if (Number.isFinite(r) && r > 0 && r <= 65.535) meters[y * width + x] = r;
    }
  }
  return { width, height, meters };
}
export function backproject(c: Camera, u: number, v: number, d: number): [number, number, number] {
  const a = (u - 0.5) * TAU + c.offset,
    p = (0.5 - v) * Math.PI,
    l = d * Math.cos(p);
  return [c.x + l * Math.sin(a), c.y + d * Math.sin(p), c.z - l * Math.cos(a)];
}
// Turn registered range samples into a discontinuity-aware mesh. Keep measured
// surfaces in front of the room shell. Reject triangles across occlusions.
export function reliefMesh(room: Space, map: Depth, cols: number, continuous = false) {
  const w = Math.min(cols, map.width),
    h = w / 2;
  const verts: number[] = [],
    tri: number[] = [],
    idx = new Int32Array((w + 1) * h).fill(-1);
  const dists: number[] = [];
  // A wall's horizontal distance is independent of elevation.
  const boundary = Array.from({ length: w }, (_, j) => {
    const u = (Math.floor(((j + 0.5) / w) * map.width) + 0.5) / map.width;
    return wallDistance(room.walls, room.camera, (u - 0.5) * TAU + room.camera.offset);
  });
  for (let i = 0; i < h; i++) {
    const row = Math.floor(((i + 0.5) / h) * map.height),
      v = (row + 0.5) / map.height;
    for (let j = 0; j < w; j++) {
      const col = Math.floor(((j + 0.5) / w) * map.width),
        u = (col + 0.5) / map.width;
      const d = map.meters[row * map.width + col];
      if (!finite(d, 0.18, 65.535)) continue;
      const [x, y, z] = backproject(room.camera, u, v, d);
      if (y < 0.035 || y > room.height - 0.1 || !inside(room.walls, x, z)) continue;
      const edge = boundary[j];
      if (Math.hypot(x - room.camera.x, z - room.camera.z) > edge - 0.12) continue;
      idx[i * (w + 1) + j] = dists.length;
      verts.push(x, y, z);
      dists.push(d);
    }
    idx[i * (w + 1) + w] = idx[i * (w + 1)];
  }
  function face(a: number, b: number, c: number) {
    if (a < 0 || b < 0 || c < 0) return;
    const low = Math.min(dists[a], dists[b], dists[c]);
    const gap = Math.max(dists[a], dists[b], dists[c]) - low;
    const limit = continuous
      ? Math.min(0.57, 0.2 * low)
      : Math.max(0.11, low * Math.min(0.18, (TAU / w) * 5.25));
    if (gap > limit) return;
    tri.push(a, b, c);
  }
  for (let i = 0; i < h - 1; i++)
    for (let j = 0; j < w; j++) {
      const a = i * (w + 1) + j,
        b = a + 1,
        c = a + w + 1,
        d = c + 1;
      // Track the shallower diagonal at occlusions and along silhouettes.
      const ad = idx[a] >= 0 && idx[d] >= 0 ? Math.abs(dists[idx[a]] - dists[idx[d]]) : Infinity;
      const bc = idx[b] >= 0 && idx[c] >= 0 ? Math.abs(dists[idx[b]] - dists[idx[c]]) : Infinity;
      if (continuous && ad < bc) {
        face(idx[a], idx[c], idx[d]);
        face(idx[a], idx[d], idx[b]);
      } else {
        face(idx[a], idx[c], idx[b]);
        face(idx[b], idx[c], idx[d]);
      }
    }
  return { vertices: new Float32Array(verts), indices: tri };
}

// For a level panorama the ray's intersection with Y=0 is known from
// eye height. Convert back into the same percentages used by the 2D plan.
export function fromGroundClick(c: Camera, l: Level, u: number, v: number): XY {
  const d = c.y / Math.sin((v - 0.5) * Math.PI);
  const [x, , z] = backproject(c, u, v, d);
  return [
    Math.round((0.5 + x / l.width) * 10000) / 100,
    Math.round((0.5 + (z * l.aspect) / l.width) * 10000) / 100,
  ];
}
