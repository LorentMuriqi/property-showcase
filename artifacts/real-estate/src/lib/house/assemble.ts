import { baseline, chain, type Baseline } from "./survey";
import { eye, ceiling, shot, trace, type Shot } from "./field";
import type { Patches } from "./inference";
import { findPortal, consolidate, type Portal } from "./portals";
import { type Plan, type Pin, wrap } from "../auraPlan";
import { clamp, covers, overlaps as intersect, validPolygon, type Level, type XY } from "./geometry";
import {
  EYE,
  HEIGHT,
  Q,
  correspondences,
  pair,
  rotate,
  similarity,
  throughDoor,
  turn,
  type Link,
  type View,
} from "./vision";

import { fitPair, connectConfirmed, sharedOutline, type Capture } from "./roomFit";
type Group = { source: View; views: Capture[]; x: number; z: number; angle: number; index: number };
type Edge = { a: Group; b: Group; from: Capture; to: Capture; axis: number; reverse: number; weight: number };
export type LayoutInput = { roomSets?: number[][]; floors: string[]; pins: Plan["pins"]; links: Link[] };
export type Model = {
  calibrated?: boolean;
  passages?: [number, number][];
  atlases?: Record<string, import("./atlas").Atlas>;
  v: 1;
  levels: Level[];
  pins: Plan["pins"];
  detail: Record<string, string>;
  partners: Record<string, number>;
  sections: Record<string, number>;
  ai: number;
  stereo: number;
  unavailable?: boolean;
  approximate?: number[];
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

type MatchEdge = { a: View; b: View; dx: number; dz: number; yaw: number; weight: number };
function group(views: View[], cfg: LayoutInput, tick: (i: number) => void, ready: boolean) {
  // Connect overlapping sweeps even when two end cameras have almost
  // nothing directly in common. Match in both directions, reject a weak
  // agreement on only one feature cluster (e.g. two similar windows).
  const portals: Portal[] = [],
    connections: Link[] = [],
    edges: MatchEdge[] = [];
  const baselines: Baseline[] = [];
  const rooms = new Map<number, number[]>();
  for (const ids of cfg.roomSets ?? []) for (const id of ids) rooms.set(id, ids);
  const canSurvey = ready && views.length >= 3 && views.length <= 24 && !views.some(v => rooms.has(v.id));
  const linked = new Set(cfg.links.flatMap(l => [l.a + "/" + l.b, l.b + "/" + l.a]));
  const rank = new Map(views.map(v => [v, 0]));
  // Keep registration independent of the scene order chosen for the tour.
  // Preserve the original order below for navigation and room labels.
  const ordered = views.slice().sort((a, b) => a.id - b.id);
  for (const [i, v] of ordered.entries()) {
    const pool = ordered.slice(0, i).map((t, k) => ({
      t,
      linked: linked.has(t.id + "/" + v.id),
      error: similarity(t, v).error,
      gap: i - k,
    }));
    pool.sort(
      (a, b) =>
        Number(b.linked) - Number(a.linked) || a.error + Math.min(6, a.gap) - b.error - Math.min(6, b.gap),
    );
    for (const { t, linked: hotspot, error, gap } of pool
      .filter(entry => rooms.get(entry.t.id) === rooms.get(v.id))
      .slice(0, 7)) {
      const skip = error > 39 && !hotspot && gap > 2;
      if (skip && !canSurvey) continue;
      // A distinctive feature may have an ambiguous second-best neighbour
      // in just one panorama. Score both directions from one distance table.
      const reverse: ReturnType<typeof correspondences> = [];
      const matches = correspondences(t, v, reverse);
      if (canSurvey) {
        const result = baseline(t, v, matches, reverse);
        if (result) baselines.push(result);
      }
      if (skip) continue;
      const solve = (a: View, b: View, hits: typeof matches) => {
        const direct = pair(a, b, hits);
        const m = direct ?? fitPair(a, b, hits, cfg.links);
        if (!m || (direct && !covers(a.outline, m.dx, m.dz))) return;
        const yaw = turn(a.angle + m.yaw - b.angle);
        const [x, z] = rotate([-m.dx, -m.dz], -yaw);
        if (direct && !covers(b.outline, x, z)) return;
        const weight = (Math.min(145, m.support) * Math.min(1, m.span / 9)) / (1 + m.error * 18);
        return { a, b, dx: m.dx, dz: m.dz, x, z, yaw, weight };
      };
      const first = solve(t, v, matches),
        second = solve(v, t, reverse);
      const best =
        first &&
        (!second || first.weight > second.weight || (first.weight === second.weight && t.hash < v.hash))
          ? first
          : second;
      if (!best) {
        const portal = rooms.has(t.id) ? undefined : findPortal(t, v, matches, reverse, hotspot);
        if (portal) portals.push(portal);
        else if (!hotspot && error < 35) {
          const link = throughDoor(t, v, matches) ?? throughDoor(v, t, reverse);
          if (link) connections.push(link);
        }
        continue;
      }
      const { a, b, dx, dz, x, z, yaw, weight } = best;
      edges.push({ a, b, dx, dz, yaw, weight }, { a: b, b: a, dx: x, dz: z, yaw: -yaw, weight });
      for (const q of [t, v]) rank.set(q, rank.get(q)! + weight);
    }
    tick(i);
  }
  edges.sort((a, b) => b.weight - a.weight);
  const free = new Set(ordered),
    groups: Group[] = [];
  // Central, well supported images supply the reference coordinates.
  const score = (a: View) => Math.log(1 + rank.get(a)!) + 0.5 * Math.min(2, ...a.sides) + a.sense;
  const priority = views.slice().sort((a, b) => score(b) - score(a) || a.id - b.id);
  for (const source of priority) {
    if (!free.delete(source)) continue;
    const pos = new Map<View, Capture>();
    pos.set(source, { id: source.id, x: 0, z: 0, offset: source.angle, quality: 0 });
    function project(e: MatchEdge) {
      const p = pos.get(e.a)!;
      const theta = p.offset - e.a.angle;
      const [x, z] = rotate([e.dx, e.dz], theta);
      return {
        id: e.b.id,
        x: p.x + x,
        z: p.z + z,
        offset: turn(theta + e.yaw + e.b.angle),
        quality: e.weight,
        approx: p.approx,
      };
    }
    for (;;) {
      const edge = edges.find(e => {
        if (!free.has(e.b) || !pos.has(e.a)) return false;
        const r = project(e);
        if (Math.hypot(r.x, r.z) > Math.max(9, ...source.sides.map(s => s * 2.2))) return false;
        // Close a loop only when independent paths agree on the camera.
        for (const alt of edges) {
          if (alt === e || alt.b !== e.b || !pos.has(alt.a) || alt.weight < e.weight * 0.6) continue;
          const c = project(alt);
          if (Math.hypot(c.x - r.x, c.z - r.z) > 0.55 || Math.abs(turn(c.offset - r.offset)) > 0.14)
            return false;
        }
        return true;
      });
      if (!edge) {
        const confirmed = rooms.get(source.id);
        if (!confirmed) break;
        const join = connectConfirmed(pos, free, confirmed, cfg.links, cfg.pins);
        if (!join) break;
        pos.set(join.dest, join.pin);
        free.delete(join.dest);
        continue;
      }
      pos.set(edge.b, project(edge));
      free.delete(edge.b);
    }
    const local = edges.filter(e => pos.has(e.a) && pos.has(e.b));
    for (let round = 0; round < 6; round++) {
      for (const [v, p] of pos) {
        if (v === source) continue;
        let x = 0,
          z = 0,
          a = 0,
          w = 0;
        for (const e of local) {
          if (e.b !== v) continue;
          const q = project(e);
          const error = Math.hypot(p.x - q.x, p.z - q.z) + 3 * Math.abs(turn(p.offset - q.offset));
          const weight = e.weight / (1 + (error / 0.16) ** 2);
          x += weight * q.x;
          z += weight * q.z;
          a += weight * turn(q.offset - p.offset);
          w += weight;
        }
        if (w > 0 && Math.hypot(x / w - p.x, z / w - p.z) < 0.6) {
          p.x = x / w;
          p.z = z / w;
          p.offset = turn(p.offset + a / w);
        }
      }
    }
    const ref = sharedOutline(source, pos);
    groups.push({
      source: ref,
      views: [...pos.values()],
      index: Math.min(...Array.from(pos.keys(), x => views.indexOf(x))),
      x: 0,
      z: 0,
      angle: 0,
    });
  }
  groups.sort((a, b) => a.index - b.index);
  // Do not connect two possible destinations through the same opening.
  const owner = new Map(groups.flatMap(g => g.views.map(c => [c.id, g] as const)));
  const valid = portals.filter(p => owner.get(p.a) !== owner.get(p.b));
  const destination = (p: Portal, id: number) => owner.get(p.a === id ? p.b : p.a);
  const bearing = (p: Portal, id: number) => (id === p.a ? p.yaw : id === p.b ? p.target + Math.PI : NaN);
  const unique = valid.filter(
    p =>
      !valid.some(
        q =>
          p !== q &&
          q.score > 0.7 * p.score &&
          [p.a, p.b].some(
            id =>
              destination(p, id) !== destination(q, id) &&
              Math.abs(turn(bearing(p, id) - bearing(q, id))) < 0.35,
          ),
      ),
  );
  return { groups, connections, baselines, portals: unique.sort((a, b) => b.score - a.score) };
}
function connect(groups: Group[], cfg: LayoutInput, estimated: Link[], portals: Portal[]) {
  const table = new Map<number, { g: Group; c: Capture }>();
  for (const g of groups) for (const c of g.views) table.set(c.id, { g, c });
  const links = new Map(cfg.links.map(l => [l.a + "/" + l.b, l]));
  const edges: Edge[] = [];
  function add(l: Link, weight: number, verified = false) {
    const a = table.get(l.a),
      b = table.get(l.b);
    if (!a || !b || a.g === b.g) return;
    const back = links.get(l.b + "/" + l.a);
    const rev = verified ? l.target! + Math.PI : (back?.yaw ?? (l.target ?? l.yaw) + Math.PI);
    const axis = a.c.offset + l.yaw,
      reverse = b.c.offset + rev;
    // Prefer the near doorway over a line of sight through several rooms.
    const close = l.pitch != null && l.pitch < 0 && l.pitch >= -Math.PI / 2 ? Math.sin(-l.pitch) : 0;
    const priority = weight + (back ? 3 : l.target != null ? 1 : 0) + close;
    edges.push(
      { a: a.g, b: b.g, from: a.c, to: b.c, axis, reverse, weight: priority },
      { a: b.g, b: a.g, from: b.c, to: a.c, axis: reverse, reverse: axis, weight: priority },
    );
  }
  for (const l of portals) add(l, l.open ? 20 : 14, true);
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
// shells stay axis aligned and never intersect. Independent components have separate
// views. Packing is only for the internal normalised plan coordinates.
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
  const position: XY = [b.x, b.z];
  const wall = across ? 0 : 1,
    along = 1 - wall;
  const direction = Math.sign(across ? u : v);
  const objects = placed.map(g => {
    const shape = walls(g).map<XY>(([x, z]) => [round(x), round(z)]);
    return { shape, box: bounds(shape) };
  });
  const outline = walls(b).map<XY>(([x, z]) => [round(x), round(z)]);
  const fixed = objects[placed.indexOf(a)].shape;
  const moving = bounds(outline);
  const fits = (shape: XY[]) => {
    const box = bounds(shape);
    return !objects.some(
      t =>
        overlaps(t.box, box) && ((shape.length === 4 && t.shape.length === 4) || intersect(t.shape, shape)),
    );
  };
  // A fitted room may have a recessed corner. Matching its outer bounding
  // box alone can leave a visible gap. Search only opposite, parallel wall
  // segments with enough shared length to contain a passage.
  function faces(poly: XY[], sign: number) {
    return poly.flatMap((p, i) => {
      const q = poly[(i + 1) % poly.length];
      if (p[wall] !== q[wall] || sign * (wall ? -1 : 1) * (q[along] - p[along]) < 0.72) return [];
      return [{ at: p[wall], lo: Math.min(p[along], q[along]), hi: Math.max(p[along], q[along]) }];
    });
  }
  const left = faces(fixed, direction),
    right = faces(outline, -direction);
  const span = (p: (typeof left)[number], q: (typeof left)[number], shift: number) =>
    Math.min(p.hi, q.hi + shift) - Math.max(p.lo, q.lo + shift);
  if (
    left.some(p => right.some(q => Math.abs(p.at - q.at) < 0.0003 && span(p, q, 0) >= 0.72)) &&
    fits(outline)
  )
    return true;
  // The first placement can collide with a neighbouring room by a few
  // centimetres. Slide to the nearest admissible edge while constraining
  // both the observed sightline and the size of the adjustment.
  const origin: XY = [x, z],
    dest = camera(b, e.to);
  const offsets = [0];
  for (const { box } of objects) {
    const lo = across ? box.top - moving.bottom : box.left - moving.right,
      hi = across ? box.bottom - moving.top : box.right - moving.left;
    if (Math.abs(lo) <= 0.55) offsets.push(lo);
    if (Math.abs(hi) <= 0.55) offsets.push(hi);
  }
  const candidates: { shift: XY; cost: number }[] = [];
  for (const p of left)
    for (const q of right) {
      const normal = p.at - q.at;
      if (
        Math.abs(normal) > 1.35 ||
        direction * (p.at - origin[wall]) <= 0 ||
        direction * (dest[wall] - q.at) <= 0
      )
        continue;
      const min = p.lo + 0.725 - q.hi,
        max = p.hi - 0.725 - q.lo;
      if (min > max) continue;
      for (const move of [...offsets, clamp(0, min, max)]) {
        if (Math.abs(move) > 0.55 || span(p, q, move) < 0.72) continue;
        const shift: XY = across ? [normal, move] : [move, normal];
        const cx = dest[0] + shift[0] - x,
          cz = dest[1] + shift[1] - z;
        const error = Math.abs(turn(Math.atan2(cx, -cz) - axis));
        if (error > Math.PI / 22.5) continue;
        const t = (p.at - origin[wall]) / (dest[wall] + normal - origin[wall]);
        const hit = origin[along] + t * (dest[along] + move - origin[along]);
        if (hit < Math.max(p.lo, q.lo + move) - 0.03 || hit > Math.min(p.hi, q.hi + move) + 0.03) continue;
        candidates.push({ shift, cost: Math.hypot(...shift) + error * 2 });
      }
    }
  candidates.sort((a, b) => a.cost - b.cost);
  for (const {
    shift: [sx, sz],
  } of candidates) {
    if (!fits(outline.map(([x, y]) => [round(x + sx), round(y + sz)]))) continue;
    b.x = position[0] + sx;
    b.z = position[1] + sz;
    return true;
  }
  return false;
}
function arrange(groups: Group[], edges: Edge[], sections: Model["sections"]) {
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
    for (const g of parts) sections[g.source.id] = islands.length;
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

// Use one joint shell only when all cameras are registered to the
// same open space. Keep the original room/portal pipeline for every
// inconclusive floor, including explicit room groups and narrow doors.
function openSpace(
  here: View[],
  baselines: Baseline[],
  fields: Map<number, Patches>,
  patches: Map<number, Uint8Array>,
) {
  if (here.length < 3 || baselines.length < here.length - 1) return;
  const pos = chain(here, baselines, patches);
  if (!pos) return;
  const shots = new Map(pos.map(v => [v.id, shot(v, fields.get(v.id)!)]));
  const outline = trace([...shots.values()]);
  if (!outline) return;
  const box = bounds(outline),
    w = width(box) + 0.7,
    h = height(box) + 0.7;
  const map = ([x, z]: XY): XY => [
    round(((x - box.left + 0.35) * 100) / w),
    round(((z - box.top + 0.35) * 100) / h),
  ];
  const polygon = outline.map(map);
  if (!validPolygon(polygon) || !pos.every(v => covers(polygon, ...map([v.x, v.z])))) return;
  const mid = (v: (typeof pos)[number]) =>
    Math.hypot(v.x - (box.left + box.right) / 2, v.z - (box.top + box.bottom) / 2);
  const scene = pos.slice().sort((a, b) => mid(a) - mid(b))[0].id;
  const pins: Plan["pins"] = {},
    floor = here[0].floor;
  for (const v of pos) {
    const [x, y] = map([v.x, v.z]);
    pins[v.id] = { x, y, floor, offset: round(wrap((v.offset * 180) / Math.PI)) };
  }
  const level: Level = {
    floor,
    width: round(w),
    aspect: w / h,
    eye,
    height: ceiling,
    rooms: [{ scene, polygon }],
  };
  return { level, pins, shots, scene };
}
export function assemble(
  views: View[],
  cfg: LayoutInput,
  tick: (i: number) => void,
  fields?: Map<number, Patches>,
  patches?: Map<number, Uint8Array>,
) {
  const surveys = new Map<number, Map<number, Shot>>();
  const model: Model = {
    v: 1,
    pins: {},
    levels: [],
    separate: 0,
    detail: {},
    partners: {},
    sections: {},
    used: 0,
    ai: 0,
    stereo: 0,
  };
  const pairs: [number, number][] = [];
  let done = 0;
  for (const floor of cfg.floors) {
    const here = views.filter(v => v.floor === floor);
    if (!here.length) continue;
    const ready = here.every(v => !!fields?.has(v.id) && !!patches?.has(v.id));
    const { groups, connections, portals, baselines } = group(here, cfg, i => tick(done + i), ready);
    done += here.length;
    const region =
      ready && fields && patches && !portals.some(p => !p.open)
        ? openSpace(here, baselines, fields, patches)
        : undefined;
    if (region) {
      Object.assign(model.pins, region.pins);
      model.levels.push(region.level);
      model.used += here.length;
      model.sections[region.scene] = 0;
      surveys.set(region.scene, region.shots);
      continue;
    }
    model.separate += arrange(groups, connect(groups, cfg, connections, portals), model.sections);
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
        if (c.approx) (model.approximate ??= []).push(c.id);
        model.used++;
      }
      if (!model.pins[g.source.id]) continue;
      level.rooms.push({ scene: g.source.id, polygon });
      const pair = list
        .filter(c => !c.approx && Math.hypot(c.x, c.z) >= 0.2 && Math.hypot(c.x, c.z) <= 3.75)
        .sort((a, b) => b.quality - a.quality)[0];
      if (pair) pairs.push([g.source.id, pair.id]);
    }
    consolidate(level, model, portals, new Map(groups.map(g => [g.source.id, g.views.length])));
    if (level.rooms.length) model.levels.push(level);
  }
  return { model, surveys, pairs: pairs.filter(([id]) => model.sections[id] !== undefined) };
}
