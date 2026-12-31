import { area, covers, validPolygon, type Level, type XY } from "./geometry";
import type { View, Link, correspondences } from "./vision";
import type { Model } from "./assemble";

const Q = Math.PI / 2;
const turn = (a: number) => a - 4 * Q * Math.round(a / (4 * Q));
const median = (x: number[]) => x.sort((a, b) => a - b)[x.length >> 1];
type Side = { reach: number; lintel: number };
export type Portal = Link & { target: number; open: boolean; score: number };

// Keep just four measurements per panorama. Test for a horizontal frame in a
// rectified wall plane, not a horizontal line in equirectangular coordinates.
export function probe(
  lum: Uint8Array,
  width: number,
  origin: number,
  sides: number[],
  ranges: Float32Array,
  eye: number,
) {
  return sides.map((d, k): Side => {
    const a = origin + k * Q;
    const n = ranges.length;
    const mid = Math.round(n * (0.5 + a / (4 * Q)));
    const reach = median(Array.from({ length: 17 }, (_, i) => ranges[(mid + i - 8 + n * 2) % n]));
    if (d > 2.6 || reach < d + 0.32) return { reach: 0, lintel: 0 };
    const px = width / (4 * Q);
    let lintel = 0;
    for (let y = 1.88; y <= 2.56; y += 0.02) {
      let sum = 0,
        hits = 0;
      for (let j = -10; j <= 10; j++) {
        const across = j * 0.03,
          dist = Math.hypot(d, across);
        const x = (Math.floor(width / 2 + (a + Math.atan2(across, d)) * px) + 2 * width) % width;
        const read = (h: number) => lum[Math.floor(width / 4 - px * Math.atan2(h - eye, dist)) * width + x];
        const delta = read(y - 0.065) - read(y + 0.015);
        sum += Math.max(-40, Math.min(90, delta));
        if (delta > 35) hits++;
      }
      // A narrow vent or a distant door visible down a passage is insufficient.
      if (hits >= 16) lintel = Math.max(lintel, sum / 21);
    }
    return { reach, lintel };
  });
}

type Matches = ReturnType<typeof correspondences>;

// A ray through the passage must be observable on both sides. For level
// cameras the unknown height of a feature divides out of the translation
// bearing. Reject ambiguous matches, including repeated door textures.
export function findPortal(
  a: View,
  b: View,
  matches: Matches,
  reverse: Matches,
  linked: boolean,
): Portal | undefined {
  if (!a.probes || !b.probes) return;
  const candidates: Portal[] = [];
  for (const [i, p] of a.probes.entries())
    for (const [j, q] of b.probes.entries()) {
      if (!p.reach || !q.reach) continue;
      const open = Math.max(p.lintel, q.lintel) < 38;
      const long = (s: Side, d: number) => s.reach >= Math.max(2.7, 2.05 * d + 0.36);
      if (open && (!long(p, a.sides[i]) || !long(q, b.sides[j]))) continue;
      if (!open && (Math.max(p.lintel, q.lintel) < 51 || Math.min(p.reach, q.reach) < 1.55)) continue;
      const yaw = i * Q - a.angle,
        back = j * Q - b.angle;
      const evidence = (pairs: Matches, x: number, y: number) => {
        const votes: number[] = [],
          bearings = new Set<number>();
        for (const { a: s, b: t } of pairs) {
          if (s.y * t.y <= 0 || Math.min(Math.abs(s.y), Math.abs(t.y)) < 0.04) continue;
          const u = turn(s.x - x),
            v = turn(t.x - y);
          if (Math.min(Math.abs(u), Math.abs(v)) > 0.78) continue;
          const r = 1 / Math.abs(Math.tan(s.y)),
            d = 1 / Math.abs(Math.tan(t.y));
          const error = Math.atan2(r * Math.sin(u) + d * Math.sin(v), r * Math.cos(u) + d * Math.cos(v));
          if (Math.abs(error) > 0.16) continue;
          votes.push(error);
          bearings.add(Math.round(u * 30));
        }
        return { votes, count: bearings.size };
      };
      const forward = evidence(matches, yaw, back);
      const backward = evidence(reverse, back, yaw);
      const best = forward.votes.length >= backward.votes.length ? forward : backward;
      const n = best.votes.length;
      if (open) {
        if (
          n < (linked ? 6 : 10) ||
          best.count < 4 ||
          Math.min(forward.votes.length, backward.votes.length) < 3
        )
          continue;
      } else if (n < 3 || best.count < 2 || Math.min(forward.votes.length, backward.votes.length) < 2)
        continue;
      const shift = median([...forward.votes, ...backward.votes]);
      candidates.push({
        a: a.id,
        b: b.id,
        yaw: turn(yaw + shift),
        target: turn(back + shift - Math.PI),
        open,
        score: n + 0.35 * Math.min(forward.votes.length, backward.votes.length),
      });
    }
  candidates.sort((x, y) => y.score - x.score);
  if (candidates.length > 1 && candidates[0].score < candidates[1].score * 1.5) return;
  return candidates[0];
}

// Split coincident edges, cancel only the part actually shared and trace a
// single simple outline. A bounding box would fill an adjacent bathroom.
export function union(a: XY[], b: XY[], l: Level, from: XY, to: XY): XY[] | undefined {
  const both = [...a, ...b],
    key = (p: XY) => p.join(",");
  const edges = new Map<string, [XY, XY]>();
  let wide = false;
  for (const poly of [a, b])
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i],
        q = poly[(i + 1) % poly.length];
      const axis = p[0] === q[0] ? 0 : 1,
        along = 1 - axis;
      if (p[axis] !== q[axis]) return;
      const points = both.filter(
        t => t[axis] === p[axis] && (t[along] - p[along]) * (t[along] - q[along]) < 0,
      );
      points.sort((u, v) => (u[along] - v[along]) * (q[along] - p[along]));
      let u = p;
      for (const v of [...points, q]) {
        if (key(u) === key(v)) continue;
        if (!edges.delete(key(v) + "/" + key(u))) edges.set(key(u) + "/" + key(v), [u, v]);
        else {
          const scale = l.width / (along ? l.aspect : 1) / 100;
          const t = (p[axis] - from[axis]) / (to[axis] - from[axis]);
          const hit = from[along] + t * (to[along] - from[along]);
          if (
            t > 0 &&
            t < 1 &&
            Math.abs(u[along] - v[along]) * scale >= 1.15 &&
            (hit - u[along]) * (hit - v[along]) < 0
          )
            wide = true;
        }
        u = v;
      }
    }
  if (!wide || !edges.size) return;
  const next = new Map<string, XY>();
  let start = a[0];
  for (const [u, v] of edges.values()) {
    if (next.has(key(u))) return;
    next.set(key(u), v);
    start = u;
  }
  let pt = start;
  const loop: XY[] = [];
  do {
    loop.push(pt);
    const dest = next.get(key(pt));
    if (!dest) return;
    next.delete(key(pt));
    pt = dest;
  } while (key(pt) !== key(start));
  if (next.size) return;
  const outline = loop.filter((p, i) => {
    const u = loop[(i + loop.length - 1) % loop.length],
      v = loop[(i + 1) % loop.length];
    return (u[0] !== p[0] || p[0] !== v[0]) && (u[1] !== p[1] || p[1] !== v[1]);
  });
  if (validPolygon(outline) && Math.abs(area(outline) - area(a) - area(b)) < 0.001) return outline;
}

export function consolidate(l: Level, model: Model, links: Portal[], counts: Map<number, number>) {
  for (const link of links) {
    const p = model.pins[link.a],
      q = model.pins[link.b];
    if (!p || !q || p.offset == null || q.offset == null) continue;
    // When an alternative edge placed a group, do not remove a different
    // wall just because the two polygons now touch.
    const axis = Math.atan2((q.x - p.x) * l.aspect, p.y - q.y);
    if (
      Math.abs(turn(axis - link.yaw - (p.offset * Math.PI) / 180)) > 0.32 ||
      Math.abs(turn(axis - link.target - (q.offset * Math.PI) / 180)) > 0.32
    )
      continue;
    const a = l.rooms.find(r => covers(r.polygon, p.x, p.y));
    const b = l.rooms.find(r => covers(r.polygon, q.x, q.y));
    if (!a || !b || a === b || model.sections[a.scene] !== model.sections[b.scene]) continue;
    if (!link.open) {
      if ((model.passages?.length ?? 0) < 256) (model.passages ??= []).push([link.a, link.b]);
      continue;
    }
    const poly = union(a.polygon, b.polygon, l, [p.x, p.y], [q.x, q.y]);
    if (!poly) continue;
    const rank = (r: typeof a) => (counts.get(r.scene) ?? 1) + Math.abs(area(r.polygon)) / 10000;
    const [keep, drop] = rank(a) >= rank(b) ? [a, b] : [b, a];
    keep.polygon = poly;
    counts.set(keep.scene, (counts.get(a.scene) ?? 1) + (counts.get(b.scene) ?? 1));
    l.rooms.splice(l.rooms.indexOf(drop), 1);
    delete model.sections[drop.scene];
  }
}
