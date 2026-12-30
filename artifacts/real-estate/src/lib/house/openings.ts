import { covers, metric, type XY, type Level } from "./geometry";
import type { MapScene, Plan } from "../auraPlan";

// All values use room-local metres. A hotspot across a floor, a gap between
// unregistered sections, or an unlinked shared edge cannot create a doorway.
export type Opening = { a: number; b: number; start: XY; end: XY };
export function openings(
  level: Level,
  plan: Plan,
  scenes: readonly MapScene[],
  passages?: unknown,
): Opening[] {
  // Catalog evidence only informs the cut in a shared wall. It cannot
  // add navigation targets, change camera orientation or alter the scenes.
  const extra = new Map<number, { toSceneId: number }[]>();
  if (Array.isArray(passages) && passages.length <= 256)
    for (const p of passages) {
      if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isSafeInteger)) continue;
      if (!extra.has(p[0])) extra.set(p[0], []);
      extra.get(p[0])!.push({ toSceneId: p[1] });
    }
  const rooms = new Map<number, number>(),
    points = new Map<number, XY>();
  const outlines = new Map(level.rooms.map(r => [r.scene, r.polygon.map(p => metric(p, level))]));
  for (const s of scenes) {
    const p = plan.pins[s.id];
    if (!p || p.floor !== level.floor) continue;
    const r = level.rooms.find(q => covers(q.polygon, p.x, p.y));
    if (r) {
      rooms.set(s.id, r.scene);
      points.set(s.id, metric([p.x, p.y], level));
    }
  }
  const found = new Map<string, { gap: Opening; cost: number }>();
  const seen = new Set<string>();
  for (const s of scenes) {
    const a = rooms.get(s.id),
      from = points.get(s.id);
    if (a == null || !from) continue;
    const links: readonly { toSceneId?: number; to_scene_id?: number | null }[] = extra.has(s.id)
      ? [...extra.get(s.id)!, ...(s.hotspots ?? [])]
      : (s.hotspots ?? []);
    for (const link of links) {
      const id = Number(link.toSceneId ?? link.to_scene_id),
        b = rooms.get(id),
        to = points.get(id);
      if (b == null || a === b || !to || seen.has(id + "/" + s.id)) continue;
      seen.add(s.id + "/" + id);
      const p = outlines.get(a)!,
        q = outlines.get(b)!;
      const key = Math.min(a, b) + "/" + Math.max(a, b);
      for (let i = 0; i < p.length; i++)
        for (let j = 0; j < q.length; j++) {
          const u = p[i],
            v = p[(i + 1) % p.length],
            w = q[j],
            z = q[(j + 1) % q.length];
          const axis = Math.abs(u[0] - v[0]) < 0.001 ? 0 : 1,
            along = 1 - axis;
          if (
            Math.abs(u[axis] - v[axis]) > 0.001 ||
            Math.abs(u[axis] - w[axis]) > 0.003 ||
            Math.abs(u[axis] - z[axis]) > 0.003
          )
            continue;
          if ((v[along] - u[along]) * (z[along] - w[along]) >= 0) continue;
          const lo = Math.max(Math.min(u[along], v[along]), Math.min(w[along], z[along]));
          const hi = Math.min(Math.max(u[along], v[along]), Math.max(w[along], z[along]));
          if (hi - lo < 0.72 || Math.abs(to[axis] - from[axis]) < 0.02) continue;
          const t = (u[axis] - from[axis]) / (to[axis] - from[axis]);
          if (t <= 0 || t >= 1) continue;
          const v0 = from[along] + t * (to[along] - from[along]);
          if (v0 < lo - 0.06 || v0 > hi + 0.06) continue;
          const half = Math.min(0.45, (hi - lo - 0.12) / 2);
          const c = Math.min(hi - half - 0.06, Math.max(lo + half + 0.06, v0));
          const cost = Math.abs(c - v0) * 4 + Math.hypot(to[0] - from[0], to[1] - from[1]);
          const pt = (v: number): XY => (axis ? [v, u[1]] : [u[0], v]);
          if (!found.has(key) || cost < found.get(key)!.cost)
            found.set(key, { cost, gap: { a, b, start: pt(c - half), end: pt(c + half) } });
        }
    }
  }
  return Array.from(found.values(), v => v.gap);
}
