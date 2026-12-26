import { type Plan, type Pin, wrap } from "../auraPlan";
import { clamp, covers, validPolygon, type Level, type XY } from "./geometry";
import { EYE, HEIGHT, Q, pair, rotate, similarity, throughDoor, turn, type Link, type View } from "./vision";

type Capture = { id: number; x: number; z: number; offset: number; quality: number };
type Group = { source: View; views: Capture[]; x: number; z: number; angle: number; index: number };
type Edge = { a: Group; b: Group; from: Capture; to: Capture; axis: number; reverse: number; weight: number };
export type LayoutInput = { floors: string[]; pins: Plan["pins"]; links: Link[] };
export type Model = {
  v: 1;
  levels: Level[];
  pins: Plan["pins"];
  detail: Record<string, string>;
  ai: number;
  stereo: number;
  unavailable?: boolean;
  separate: number;
  used: number;
};
type Bounds = { left: number; right: number; top: number; bottom: number };
const bounds = (p: XY[]): Bounds => ({
  left: Math.min(...p.map(q => q[0])),
  right: Math.max(...p.map(q => q[0])),
  top: Math.min(...p.map(q => q[1])),
  bottom: Math.max(...p.map(q => q[1])),
});
const width = (b: Bounds) => b.right - b.left;
const height = (b: Bounds) => b.bottom - b.top;
const transform = (g: Group, pt: XY): XY => {
  const [x, z] = rotate(pt, g.angle);
  return [g.x + x, g.z + z];
};
const walls = (g: Group) => g.source.outline.map(p => transform(g, p));
const camera = (g: Group, c: Capture) => transform(g, [c.x, c.z]);
const overlaps = (a: Bounds, b: Bounds) =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.001 &&
  Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.001;
const round = (x: number) => Math.round(x * 10000) / 10000;

function group(views: View[], cfg: LayoutInput, tick: (i: number) => void) {
  const groups: Group[] = [],
    connections: Link[] = [];
  const neighbours = new Map<number, Set<number>>();
  for (const l of cfg.links) {
    for (const [i, j] of [
      [l.a, l.b],
      [l.b, l.a],
    ]) {
      if (!neighbours.has(i)) neighbours.set(i, new Set());
      neighbours.get(i)!.add(j);
    }
  }
  for (const [i, v] of views.entries()) {
    tick(i);
    const candidates = groups
      .map(g => ({
        g,
        error: similarity(g.source, v).error,
        linked: g.views.some(t => neighbours.get(v.id)?.has(t.id)),
      }))
      .sort((a, b) => Number(b.linked) - Number(a.linked) || a.error - b.error);
    let added = false;
    for (const { g, linked, error } of candidates.slice(0, 5)) {
      if (error > 36 && !linked) continue;
      const m = pair(g.source, v);
      if (m && covers(g.source.outline, m.dx, m.dz)) {
        g.views.push({ id: v.id, x: m.dx, z: m.dz, offset: g.source.angle + m.yaw, quality: m.support });
        added = true;
        break;
      }
      if (!linked && error < 31) {
        const l = throughDoor(g.source, v);
        if (l) connections.push(l);
      }
    }
    if (!added)
      groups.push({
        source: v,
        index: groups.length,
        views: [{ id: v.id, x: 0, z: 0, offset: v.angle, quality: 0 }],
        x: 0,
        z: 0,
        angle: 0,
      });
  }
  return { groups, connections };
}

function connect(groups: Group[], cfg: LayoutInput, estimated: Link[]) {
  const table = new Map<number, { g: Group; c: Capture }>();
  for (const g of groups) for (const c of g.views) table.set(c.id, { g, c });
  const links = new Map(cfg.links.map(l => [l.a + "/" + l.b, l]));
  const edges: Edge[] = [];
  function add(l: Link, weight: number) {
    const a = table.get(l.a),
      b = table.get(l.b);
    if (!a || !b || a.g === b.g) return;
    const back = links.get(l.b + "/" + l.a);
    const rev = back?.yaw ?? (l.target ?? l.yaw) + Math.PI;
    const axis = a.c.offset + l.yaw,
      reverse = b.c.offset + rev;
    const priority = weight + (back ? 3 : l.target != null ? 1 : 0);
    edges.push(
      { a: a.g, b: b.g, from: a.c, to: b.c, axis, reverse, weight: priority },
      { a: b.g, b: a.g, from: b.c, to: a.c, axis: reverse, reverse: axis, weight: priority },
    );
  }
  for (const l of cfg.links) add(l, 7);
  for (const l of estimated) add(l, 3);
  // Existing pin relationships may resolve a missing view link. Never move
  // the saved 2D pins, nor require any for automatic reconstruction.
  const pins = groups.map(g => ({ g, p: cfg.pins[g.source.id] })).filter(t => t.p);
  for (const { g, p } of pins) {
    const near = pins
      .filter(t => t.g !== g && p.floor === t.p.floor)
      .map(t => ({ ...t, d: Math.hypot(t.p.x - p.x, t.p.y - p.y) }))
      .sort((a, b) => a.d - b.d);
    for (const t of near.slice(0, 3)) {
      if (t.d < 0.25) continue;
      const axis = Math.atan2(t.p.x - p.x, p.y - t.p.y);
      const local = (a: Group, v: Pin) =>
        v.offset === null ? 0 : a.source.angle - (v.offset * Math.PI) / 180;
      edges.push({
        a: g,
        b: t.g,
        from: g.views[0],
        to: t.g.views[0],
        axis: axis + local(g, p),
        reverse: axis + Math.PI + local(t.g, t.p),
        weight: 1 / (1 + t.d),
      });
    }
  }
  return edges.sort((a, b) => b.weight - a.weight);
}

// Attach the two inferred shells along the observed door bearing. The
// shells stay axis aligned and never intersect. Disconnected components
// remain visibly separated instead of inventing doors or a hallway.
function join(e: Edge, placed: Group[]) {
  const a = e.a,
    b = e.b,
    axis = e.axis + a.angle;
  b.angle = Q * Math.round(turn(axis + Math.PI - e.reverse) / Q);
  b.x = b.z = 0;
  const r = bounds(walls(a)),
    s = bounds(walls(b)),
    [x, z] = camera(a, e.from),
    [dx, dz] = camera(b, e.to);
  const u = Math.sin(axis),
    v = -Math.cos(axis);
  const ix = u > 0 ? r.right - s.left : r.left - s.right,
    iz = v > 0 ? r.bottom - s.top : r.top - s.bottom;
  const tx = (ix + dx - x) / (Math.abs(u) < 1e-6 ? 1e-6 : u),
    tz = (iz + dz - z) / (Math.abs(v) < 1e-6 ? 1e-6 : v);
  const across = Math.abs(u) > 1e-5 && (Math.abs(v) < 1e-5 || tx <= tz);
  const snap = (pos: number, p: number, q: number) =>
    Math.abs(pos - p) < 0.34 ? p : Math.abs(pos - q) < 0.34 ? q : pos;
  b.x = across
    ? ix
    : snap(
        clamp(x + u * tz - dx, r.left - s.right + 0.48, r.right - s.left - 0.48),
        r.left - s.left,
        r.right - s.right,
      );
  b.z = !across
    ? iz
    : snap(
        clamp(z + v * tx - dz, r.top - s.bottom + 0.48, r.bottom - s.top - 0.48),
        r.top - s.top,
        r.bottom - s.bottom,
      );
  const aim = bounds(walls(b));
  return !placed.some(g => overlaps(bounds(walls(g)), aim));
}
function arrange(groups: Group[], edges: Edge[]) {
  const free = new Set(groups),
    islands: { parts: Group[]; box: Bounds }[] = [];
  for (const start of groups) {
    if (!free.delete(start)) continue;
    start.x = start.z = start.angle = 0;
    const parts = [start];
    while (free.size) {
      const e = edges.find(t => free.has(t.b) && parts.includes(t.a) && join(t, parts));
      if (!e) break;
      parts.push(e.b);
      free.delete(e.b);
    }
    islands.push({ parts, box: bounds(parts.flatMap(walls)) });
  }
  const span = Math.max(
    ...islands.map(g => width(g.box)),
    Math.sqrt(islands.reduce((s, g) => s + (width(g.box) + 1) * (height(g.box) + 1), 0)) * 1.24,
  );
  let x = 0,
    y = 0,
    row = 0;
  for (const { parts, box } of islands) {
    if (x && x + width(box) > span) {
      x = 0;
      y += row + 1.25;
      row = 0;
    }
    for (const g of parts) {
      g.x += x - box.left;
      g.z += y - box.top;
    }
    x += width(box) + 1.25;
    row = Math.max(row, height(box));
  }
  return islands.length - 1;
}

export function assemble(views: View[], cfg: LayoutInput, tick: (i: number) => void) {
  const model: Model = { v: 1, pins: {}, levels: [], separate: 0, detail: {}, used: 0, ai: 0, stereo: 0 };
  const pairs: [number, number][] = [];
  let done = 0;
  for (const floor of cfg.floors) {
    const here = views.filter(v => v.floor === floor);
    if (!here.length) continue;
    const { groups, connections } = group(here, cfg, i => tick(done + i));
    done += here.length;
    model.separate += arrange(groups, connect(groups, cfg, connections));
    const box = bounds(groups.flatMap(walls));
    const w = width(box) + 0.7,
      h = height(box) + 0.7;
    if (w > 500 || h > 500 || w / h > 20 || w / h < 0.05)
      throw Error("Përmasat e modelit janë tepër të mëdha.");
    const map = ([x, y]: XY): XY => [
      round((100 * (x - box.left + 0.35)) / w),
      round((100 * (y - box.top + 0.35)) / h),
    ];
    const level: Level = { floor, width: round(w), aspect: w / h, eye: EYE, height: HEIGHT, rooms: [] };
    for (const g of groups) {
      const polygon = walls(g).map(map);
      if (!validPolygon(polygon)) continue;
      const list: Capture[] = [];
      for (const c of g.views) {
        const [x, y] = map(camera(g, c));
        if (!covers(polygon, x, y)) continue;
        model.pins[c.id] = { x, y, floor, offset: round(wrap(((c.offset + g.angle) * 180) / Math.PI)) };
        list.push(c);
        model.used++;
      }
      if (!model.pins[g.source.id]) continue;
      level.rooms.push({ scene: g.source.id, polygon });
      const pair = list
        .filter(c => Math.hypot(c.x, c.z) >= 0.2 && Math.hypot(c.x, c.z) <= 3.75)
        .sort((a, b) => b.quality - a.quality)[0];
      if (pair) pairs.push([g.source.id, pair.id]);
    }
    if (level.rooms.length) model.levels.push(level);
  }
  return { model, pairs };
}
