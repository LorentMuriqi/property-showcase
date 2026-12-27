import { type Space, type XY } from "./geometry";

// Derived colour atlas and a small set of supported, level surfaces.
// All dimensions come from the same floor coordinates as the plan.
export type Solid = [number, number, number, number, number];
export type Atlas = { v: 1; size: number; blocks: Solid[]; image: string; views: number };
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
};
export function bounds({ walls }: Space) {
  const x = walls.map(p => p[0]),
    z = walls.map(p => p[1]);
  return { left: Math.min(...x), top: Math.min(...z), right: Math.max(...x), bottom: Math.max(...z) };
}
// A stable chart for each plane, shared by the authoring worker and Three.
// Leave a gutter so interpolation near an edge cannot sample its neighbour.
export function chart(room: Space, blocks: Solid[], size: number) {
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
  function walls(points: XY[], h: number, object: boolean) {
    for (const [i, [x, z]] of points.entries()) {
      const [u, v] = points[(i + 1) % points.length],
        len = Math.hypot(u - x, v - z);
      if (len < 1e-6) throw Error("Kontur i pavlefshëm.");
      add(x, 0, z, (u - x) / len, (v - z) / len, len, h, false, object);
    }
  }
  const { left, top, right, bottom } = bounds(room);
  add(left, 0, top, 1, 0, right - left, bottom - top, true, false);
  walls(room.walls, room.height, false);
  for (const [x, z, r, b, h] of blocks) {
    add(x, h, z, 1, 0, r - x, b - z, true, true);
    walls(
      [
        [x, z],
        [x, b],
        [r, b],
        [r, z],
      ],
      h,
      true,
    );
  }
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
