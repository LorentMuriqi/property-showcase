import { area, covers, finite, metric, validPolygon, type Level, type XY } from "./geometry";
import type { Model } from "./assemble";
import type { MapScene, Plan, Sheet } from "../auraPlan";
import { openings, type Opening } from "./openings";

// A small geometry-only drawing can travel with the existing auto3d metadata.
// No pixels, depth arrays, arbitrary markup, URLs or model downloads in 2D.
type PackedRoom = [number, number, number[]];
type PackedFloor = [string, number, number, PackedRoom[], number[][]];
export function packDrawing(model: Model): string {
  const data: PackedFloor[] = model.levels.map(l => [
    l.floor,
    l.width,
    Math.round(l.aspect * 1e6) / 1e6,
    l.rooms.map(r => [r.scene, model.sections[r.scene] ?? 0, r.polygon.flat()]),
    Object.entries(model.pins)
      .filter(([, p]) => p.floor === l.floor)
      .map(([id, p]) => [+id, p.x, p.y, p.offset ?? 0]),
  ]);
  const packed = JSON.stringify(data);
  if (!data.length || packed.length > 340000) throw Error("Plani është tepër i madh. Ndaje turin në pjesë.");
  return packed;
}
export type Part = {
  id: string;
  name: string;
  plan: Plan;
  level: Level;
  rooms: DrawRoom[];
  passages: Opening[];
  area: number;
  width: number;
  height: number;
  sceneIds: Set<number>;
};
export type DrawRoom = {
  id: number;
  name: string;
  area: number;
  points: XY[];
  ids: number[];
  size: XY;
  origin: XY;
};
const bounds = (p: XY[]) => {
  const x = p.map(q => q[0]),
    y = p.map(q => q[1]);
  const left = Math.min(...x),
    top = Math.min(...y);
  return { left, top, w: Math.max(...x) - left, h: Math.max(...y) - top };
};
export function readDrawing(base: Plan, scenes: readonly MapScene[]): Part[] {
  const sheet: Sheet | undefined = base.auto3d?.sheet;
  if (!sheet?.enabled || !sheet.data || sheet.data.length > 340000) return [];
  try {
    const rows: PackedFloor[] = JSON.parse(sheet.data);
    if (!Array.isArray(rows) || rows.length > 100) return [];
    const byId = new Map(scenes.map(s => [s.id, s]));
    const parts: Part[] = [];
    const floors = new Set<string>();
    let ordinal = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 5) throw Error();
      const [floor, w, aspect, polys, poses] = row,
        src = base.floors.find(f => f.id === floor);
      if (!src) continue;
      if (
        floors.has(floor) ||
        !finite(w, 1, 500) ||
        !finite(aspect, 0.05, 20) ||
        !Array.isArray(polys) ||
        polys.length > 256 ||
        !Array.isArray(poses) ||
        poses.length > 6000
      )
        throw Error();
      floors.add(floor);
      const groups = new Map<number, Level["rooms"]>();
      const seen = new Set<number>();
      for (const [id, part, values] of polys) {
        if (!byId.has(id)) continue;
        if (
          seen.has(id) ||
          !Number.isInteger(part) ||
          !finite(part, 0, 255) ||
          !Array.isArray(values) ||
          values.length % 2 ||
          values.length > 96
        )
          throw Error();
        seen.add(id);
        const polygon: XY[] = Array.from({ length: values.length / 2 }, (_, i) => [
          values[2 * i],
          values[2 * i + 1],
        ]);
        if (!validPolygon(polygon)) throw Error();
        if (!groups.has(part)) groups.set(part, []);
        groups.get(part)!.push({ scene: id, polygon });
      }
      const all = poses.filter(
        ([id, x, y, offset]) =>
          byId.has(id) && finite(x, 0, 100) && finite(y, 0, 100) && finite(offset, 0, 360),
      );
      let sub = 0;
      for (const rooms of groups.values()) {
        const box = bounds(rooms.flatMap(r => r.polygon));
        const unitX = w / 100,
          unitY = unitX / aspect;
        const pad = Math.max(0.53, Math.max(box.w * unitX, box.h * unitY) * 0.065);
        const width = box.w * unitX + pad * 2,
          height = box.h * unitY + pad * 2;
        const xy = ([x, y]: XY): XY => [
          (100 * ((x - box.left) * unitX + pad)) / width,
          (100 * ((y - box.top) * unitY + pad)) / height,
        ];
        const pins: Plan["pins"] = {},
          ids = new Set<number>();
        const level: Level = { floor, width, aspect: width / height, eye: 1.5, height: 2.75, rooms: [] };
        const draw: DrawRoom[] = [];
        for (const r of rooms) {
          const members: number[] = [];
          for (const [id, x, y, offset] of all)
            if (!ids.has(id) && covers(r.polygon, x, y)) {
              const [u, v] = xy([x, y]);
              pins[id] = { floor, x: u, y: v, offset };
              members.push(id);
              ids.add(id);
            }
          if (!members.includes(r.scene)) continue;
          const polygon = r.polygon.map(xy);
          level.rooms.push({ scene: r.scene, polygon });
          const points = polygon.map(p => metric(p, level)),
            b = bounds(points);
          const title = [r.scene, ...members]
            .map(id => byId.get(id)?.title?.trim())
            .find(t => t && !/^(?:skena|scene|foto|panorama)?[\s#._-]*\d+$/i.test(t));
          ordinal++;
          draw.push({
            id: r.scene,
            name: title?.slice(0, 70) || "Dhoma " + ordinal,
            area: Math.abs(area(points)),
            points,
            ids: members,
            size: [b.w, b.h],
            origin: [b.left, b.top],
          });
        }
        if (!draw.length) continue;
        const plan: Plan = { v: 1, rev: base.rev, floors: [{ ...src, image: "" }], pins };
        const name = src.name + (groups.size > 1 ? " · Pjesa " + ++sub : "");
        parts.push({
          id: floor + "/" + sub,
          name,
          plan,
          level,
          rooms: draw,
          passages: openings(level, plan, scenes, sheet.passages),
          area: draw.reduce((s, r) => s + r.area, 0),
          width,
          height,
          sceneIds: ids,
        });
      }
    }
    return parts;
  } catch {
    return [];
  }
}
