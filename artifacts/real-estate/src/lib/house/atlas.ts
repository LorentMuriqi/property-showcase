import { type Space, type XY } from "./geometry";

// Derived colour atlas and a small set of supported, level surfaces.
// All dimensions come from the same floor coordinates as the plan.
// V1 stored only a ground footprint and its height. V2 adds the underside,
// edge radius, neutral colour for hidden surfaces and a photographed-face mask.
export type Block = [number, number, number, number, number, number, number, number, number];
export type Solid = [number, number, number, number, number] | Block;
export type Relief = { w: number; h: number; data: string };
export type Atlas = {
  mesh?: string;
  /** UV island index and its supporting wall. Absent for freestanding surfaces. */
  wallTiles?: [number, number][];
  refineSurfaces?: boolean;
  relief?: Relief;
  v: 1 | 2;
  size: number;
  blocks: Solid[];
  image: string;
  views: number;
};
export type Patch = {
  x: number;
  y: number;
  z: number;
  ux: number;
  uz: number;
  horizontal: boolean;
  w: number;
  h: number;
  px: number;
  py: number;
  sw: number;
  sh: number;
  object: boolean;
  block?: Block;
  side?: number;
};
export function bounds({ walls }: Space) {
  const x = walls.map(p => p[0]),
    z = walls.map(p => p[1]);
  return { left: Math.min(...x), top: Math.min(...z), right: Math.max(...x), bottom: Math.max(...z) };
}
// A stable chart for each plane, shared by the authoring worker and Three.
// Leave a gutter so interpolation near an edge cannot sample its neighbour.
export function chart(room: Space, blocks: Solid[], size: number, tiles: { w: number; h: number }[] = []) {
  const list: Patch[] = [];
  function add(
    x: number,
    y: number,
    z: number,
    ux: number,
    uz: number,
    w: number,
    h: number,
    horizontal: boolean,
    object: boolean,
  ) {
    list.push({ x, y, z, ux, uz, w, h, horizontal, object, px: 0, py: 0, sw: 0, sh: 0 });
  }
  function walls(points: XY[], h: number, object: boolean, base = 0) {
    for (const [i, [x, z]] of points.entries()) {
      const [u, v] = points[(i + 1) % points.length],
        len = Math.hypot(u - x, v - z);
      if (len < 1e-6) throw Error("Kontur i pavlefshëm.");
      add(x, base, z, (u - x) / len, (v - z) / len, len, h, false, object);
    }
  }
  const { left, top, right, bottom } = bounds(room);
  add(left, 0, top, 1, 0, right - left, bottom - top, true, false);
  walls(room.walls, room.height, false);
  for (const item of blocks) {
    const [x, z, r, b, h, base = 0] = item;
    const first = list.length;
    add(x, h, z, 1, 0, r - x, b - z, true, true);
    walls(
      [
        [x, z],
        [x, b],
        [r, b],
        [r, z],
      ],
      h - base,
      true,
      base,
    );
    if (item.length === 9)
      for (let i = 0; i < 5; i++) {
        list[first + i].block = item;
        list[first + i].side = i;
      }
  }
  for (const t of tiles) add(0, 0, 0, 1, 0, t.w, t.h, false, true);
  const order = list.slice().sort((a, b) => b.h - a.h || b.w - a.w);
  const area = list.reduce((n, r) => n + r.w * r.h, 0);
  for (let scale = Math.min(155, size / Math.sqrt(area)); scale > 0.01; scale *= 0.94) {
    let x = 0,
      y = 0,
      row = 0;
    let valid = true;
    for (const r of order) {
      const w = (r.sw = Math.max(3, Math.round(r.w * scale))),
        h = (r.sh = Math.max(3, Math.round(r.h * scale)));
      if (x + w + 6 > size) {
        x = 0;
        y += row;
        row = 0;
      }
      if (y + h + 6 > size || w + 6 > size) {
        valid = false;
        break;
      }
      r.px = x + 3;
      r.py = y + 3;
      x += w + 6;
      row = Math.max(row, h + 6);
    }
    if (valid) return list;
  }
  throw Error("Plani ka shumë sipërfaqe për këtë cilësi.");
}

export function validBlock(b: unknown, height: number): b is Block {
  return (
    Array.isArray(b) &&
    b.length === 9 &&
    b.every(Number.isFinite) &&
    b.slice(0, 4).every(x => Math.abs(x) < 520) &&
    b[2] - b[0] >= 0.002 &&
    b[3] - b[1] >= 0.002 &&
    b[5] >= 0 &&
    b[4] <= height &&
    b[4] - b[5] >= 0.002 &&
    b[6] >= 0 &&
    b[6] <= 1 &&
    Number.isInteger(b[7]) &&
    b[7] >= 0 &&
    b[7] <= 0xffffff &&
    Number.isInteger(b[8]) &&
    b[8] >= 0 &&
    b[8] <= 31
  );
}
function surfaceGrid(g: Relief) {
  return (
    !!g &&
    [g.w, g.h].every(v => Number.isInteger(v) && v >= 3 && v <= 265) &&
    typeof g.data === "string" &&
    g.data.length === 4 * Math.ceil((g.w * g.h) / 3) &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(g.data) &&
    (g.data.endsWith("==") ? 1 : g.data.endsWith("=") ? 2 : 0) === (g.w * g.h) % 3
  );
}
export function validSurface(a: unknown, height: number): a is Atlas {
  const t = a as Atlas | null;
  return (
    !!t &&
    t.v === 2 &&
    [512, 768, 1024, 1280, 1536, 1792, 2048].includes(t.size) &&
    Number.isSafeInteger(t.views) &&
    t.views > 0 &&
    t.views <= 1000 &&
    Array.isArray(t.blocks) &&
    t.blocks.length <= 72 &&
    t.blocks.every(b => validBlock(b, height)) &&
    (t.mesh === undefined ||
      (!t.blocks.length &&
        t.relief === undefined &&
        typeof t.mesh === "string" &&
        t.mesh.length >= 48 &&
        t.mesh.length <= 270000 &&
        t.mesh.length % 4 === 0 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(t.mesh))) &&
    (t.relief === undefined || (!t.blocks.length && surfaceGrid(t.relief))) &&
    typeof t.image === "string" &&
    t.image.length < 2300001 &&
    (t.image.startsWith("UklGR") || t.image.startsWith("/9j/")) &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(t.image)
  );
}

// Project a cube onto the boundary of a rounded box. The worker uses the
// identical mapping to sample colour, including the curved edge of each face.
export function surfacePoint(p: Patch, u: number, v: number) {
  let x = p.x + p.ux * u * p.w,
    y = p.y + (p.horizontal ? 0 : v * p.h),
    z = p.z + p.uz * u * p.w + (p.horizontal ? v * p.h : 0);
  const b = p.block;
  if (b?.[6]) {
    const r = Math.min(b[6], (b[2] - b[0]) / 2, (b[3] - b[1]) / 2, (b[4] - b[5]) / 2);
    const dx = x - Math.max(b[0] + r, Math.min(b[2] - r, x)),
      dy = y - Math.max(b[5] + r, Math.min(b[4] - r, y)),
      dz = z - Math.max(b[1] + r, Math.min(b[3] - r, z));
    const s = r / Math.sqrt(dx * dx + dy * dy + dz * dz);
    x += dx * (s - 1);
    y += dy * (s - 1);
    z += dz * (s - 1);
  }
  return { x, y, z };
}
