import {
  EYE,
  HEIGHT,
  Q,
  turn,
  rotate,
  similarity,
  type View,
  type Link,
  type Registration,
  type correspondences,
} from "./vision";
import { clamp, covers, TAU, type XY } from "./geometry";
import type { Pin } from "../auraPlan";

export type Capture = { id: number; x: number; z: number; offset: number; quality: number; approx?: boolean };
type Match = ReturnType<typeof correspondences>[number];
type Ray = { a: number; b: number; phi: number; length: number; strength: number };
const median = (x: number[]) => x.slice().sort((a, b) => a - b)[x.length >> 1];
const validPitch = (x?: number) => (x != null && x < -0.2 && x > -1.485 ? EYE / Math.tan(-x) : 0);
function coverage(xs: number[]) {
  xs.sort((a, b) => a - b);
  let widest = xs[0] + TAU - xs[xs.length - 1];
  for (let i = 1; i < xs.length; i++) widest = Math.max(widest, xs[i] - xs[i - 1]);
  return TAU - widest;
}
type Bearing = { axis: number; distance: number; yaw?: number; reverse: boolean };
function bearing(a: View, b: View, links: Link[]): Bearing | undefined {
  const f = links.find(e => e.a === a.id && e.b === b.id),
    r = links.find(e => e.a === b.id && e.b === a.id);
  if (!f && !r) return;
  const yaw =
    f && r
      ? turn(f.yaw + Math.PI - r.yaw)
      : f?.target != null
        ? turn(f.yaw - f.target)
        : r?.target != null
          ? turn(r.target - r.yaw)
          : undefined;
  const axis = f?.yaw ?? turn(r!.yaw + Math.PI + (yaw ?? b.angle - a.angle));
  const heights = [validPitch(f?.pitch), validPitch(r?.pitch)].filter(n => n > 0 && n < 8);
  const distance = heights.length === 2 ? Math.sqrt(heights[0] * heights[1]) : (heights[0] ?? 0);
  return { axis, distance, yaw, reverse: !!f && !!r };
}
// Two level cameras observe the same point at the same height. Dividing
// horizontal directions by |tan(elevation)| removes the unknown distance
// of the feature. Correct matches then agree on the direction of travel,
// even when furniture or an alcove biases the two fitted room widths.
export function fitPair(a: View, b: View, matches: Match[], links: Link[]): Registration | null {
  const hint = bearing(a, b, links);
  const rays = matches
    .filter(p => p.a.y * p.b.y > 0 && Math.min(Math.abs(p.a.y), Math.abs(p.b.y)) > 0.052)
    .map(({ a: p, b: q }) => ({
      u: p.x,
      v: q.x,
      r: 1 / Math.abs(Math.tan(p.y)),
      s: 1 / Math.abs(Math.tan(q.y)),
      height: p.y > 0 ? HEIGHT - EYE : EYE,
    }));
  if (rays.length < 11) return null;
  const hypotheses: { value: number; pose: Registration }[] = [];
  for (let k = 0; k < 4; k++) {
    const nominal = turn(b.angle - a.angle + k * Q);
    let top: (typeof hypotheses)[number] | undefined;
    for (const bias of [0, -0.032, 0.032, -0.068, 0.068]) {
      const yaw = turn(nominal + bias);
      const votes: Ray[] = [],
        hist = new Float64Array(72);
      for (const { u, v, r, s, height } of rays) {
        const x = r * Math.sin(u) - s * Math.sin(v + yaw),
          z = -r * Math.cos(u) + s * Math.cos(v + yaw);
        const phi = Math.atan2(x, -z),
          length = Math.hypot(x, z) * height;
        if (length < 0.14 || length > 14) continue;
        const strength = clamp((1.6 * length) / height / Math.min(r, s), 0.35, 1);
        votes.push({ a: u, b: v, phi, length, strength });
        const bin = Math.round((phi * 72) / TAU) + 72;
        hist[bin % 72] += strength;
        hist[(bin + 1) % 72] += 0.68 * strength;
        hist[(bin - 1) % 72] += 0.68 * strength;
      }
      if (votes.length < 11) continue;
      const peak = hist.indexOf(Math.max(...hist)),
        mode = turn((peak * TAU) / 72);
      // The hotspot is only a prior. A visual consensus must survive checks
      // on *both* panoramas, including the angular width of visible features.
      const seeds = hint && Math.abs(turn(mode - hint.axis)) > 0.1 ? [mode, hint.axis] : [mode];
      for (let axis of seeds) {
        for (const cut of [0.21, 0.135]) {
          let sx = 0,
            sz = 0;
          for (const q of votes) {
            const w = q.strength * Math.max(0, 1 - (turn(q.phi - axis) / cut) ** 2);
            sx += w * Math.sin(q.phi);
            sz += w * Math.cos(q.phi);
          }
          if (sx || sz) axis = Math.atan2(sx, sz);
        }
        const keep = votes.filter(q => Math.abs(turn(q.phi - axis)) < 0.14);
        const aligned =
          hint &&
          Math.abs(turn(hint.axis - axis)) < 0.29 &&
          (hint.yaw === undefined || Math.abs(turn(hint.yaw - yaw)) < 0.3);
        if (keep.length < Math.max(aligned ? 11 : 15, matches.length * (aligned ? 0.165 : 0.22))) continue;
        const span = (k: "a" | "b") => new Set(keep.map(r => Math.floor(((r[k] + Math.PI) * 12) / TAU))).size;
        const width = Math.min(span("a"), span("b"));
        const ca = coverage(keep.map(q => q.a)),
          cb = coverage(keep.map(q => q.b));
        // A camera next to a wall loses one side of the panorama. Require a
        // wide field in the other camera and independent matches on both
        // sides of the baseline before accepting this asymmetric case.
        const boundary =
          width >= 5 &&
          keep.length >= Math.max(17, matches.length * 0.31) &&
          Math.min(ca, cb) >= 2.6 &&
          Math.max(ca, cb) >= 3.85;
        if (
          !boundary &&
          (width < 4 ||
            Math.min(ca, cb) < (aligned ? 3.02 : 3.53) ||
            Math.max(ca, cb) < (aligned ? 3.38 : 3.74))
        )
          continue;
        if (
          hint?.reverse &&
          hint.yaw != null &&
          Math.abs(turn(hint.yaw - yaw)) < 0.24 &&
          Math.abs(turn(hint.axis - axis)) > 0.83
        )
          continue;
        if (
          keep.filter(q => Math.cos(q.a - axis) < -0.2).length < 2 ||
          keep.filter(q => Math.cos(q.b + yaw - axis) > 0.2).length < 2
        )
          continue;
        // Stationary objects seen only through a narrow doorway provide no
        // evidence that the two cameras occupy the same open space.
        const parallax = keep.filter(q => Math.abs(turn(q.a - q.b - yaw)) > 0.065);
        if (parallax.length < Math.max(6, keep.length * 0.39)) continue;
        const error = Math.sqrt(keep.reduce((n, q) => n + turn(q.phi - axis) ** 2, 0) / keep.length);
        if (error > 0.08) continue;
        const lengths = keep.map(q => q.length).sort((x, y) => x - y);
        // Floor and ceiling features bound the scale. Furniture generally
        // produces longer baselines under the same floor-height assumption.
        const lo = lengths[Math.floor(0.2 * lengths.length)];
        const cluster = lengths.filter(n => n >= 0.74 * lo && n <= lo * 1.23);
        if (cluster.length < Math.max(4, keep.length * 0.18)) continue;
        let d = 0.6 * lo + 0.4 * median(cluster);
        if (aligned && hint.distance > 0 && Math.abs(Math.log(hint.distance / d)) < 0.45)
          d = d * 0.62 + hint.distance * 0.38;
        if (d < 0.17 || d > 4.8) continue;
        const val =
          (keep.reduce((n, q) => n + (1 - (0.52 * Math.abs(turn(q.phi - axis))) / 0.14), 0) *
            (1 + Math.min(width, 8) * 0.033) *
            (aligned ? 1.19 : 1)) /
          (1 + Math.abs(bias) * 3.7);
        const theta = axis + a.angle;
        const pose = {
          dx: d * Math.sin(theta),
          dz: -d * Math.cos(theta),
          yaw,
          support: keep.length,
          span: width,
          error,
        };
        if (!top || val > top.value) top = { value: val, pose };
      }
    }
    if (top) hypotheses.push(top);
  }
  hypotheses.sort((x, y) => y.value - x.value);
  if (!hypotheses.length || hypotheses[1]?.value > hypotheses[0].value * 0.82) return null;
  return hypotheses[0].pose;
}

// Only an explicit room confirmation permits this fallback. Bearings,
// reciprocal hotspots, existing floor pins, then wall alignment in that
// order. Never treat an approximate pose as stereo evidence.
export function connectConfirmed(
  pos: Map<View, Capture>,
  free: Set<View>,
  members: number[],
  links: Link[],
  pins: Record<string, Pin>,
) {
  const ids = new Set(members);
  let best: { source: View; dest: View; value: number; hint?: Bearing } | undefined;
  for (const [a, p] of pos)
    for (const b of free) {
      if (!ids.has(b.id)) continue;
      const hint = bearing(a, b, links);
      const pinned = !!(pins[a.id] && pins[b.id]);
      const value =
        (hint
          ? 12 + Number(hint.reverse) * 4 + Number(hint.distance > 0) * 2 + Number(hint.yaw !== undefined)
          : pinned
            ? 7
            : 1) -
        (p.approx ? 1.2 : 0) -
        Math.min(hint?.distance ?? 0, 7) * 0.09;
      if (!best || value > best.value) best = { source: a, dest: b, value, hint };
    }
  if (!best) return;
  const { source: a, dest: b, hint } = best,
    p = pos.get(a)!;
  const A = pins[a.id],
    B = pins[b.id];
  const prior =
    hint?.yaw ??
    (A && B && A.offset != null && B.offset != null
      ? ((B.offset - A.offset) * Math.PI) / 180
      : similarity(a, b).delta);
  const k = Math.round(turn(p.offset + prior - b.angle) / Q);
  const offset = turn(b.angle + k * Q);
  const ka = Math.round(turn(p.offset - a.angle) / Q);
  const sa = a.sides.map((_, i) => a.sides[(i - ka + 8) % 4]),
    sb = b.sides.map((_, i) => b.sides[(i - k + 8) % 4]);
  let dx = (sa[1] - sb[1] + sb[3] - sa[3]) / 2,
    dz = (sb[0] - sa[0] + sa[2] - sb[2]) / 2;
  if (hint) {
    const theta = p.offset + hint.axis;
    const projection = dx * Math.sin(theta) - dz * Math.cos(theta);
    const d = clamp(hint.distance || projection, 0.35, Math.min(5.5, Math.max(...sa, ...sb)));
    dx = d * Math.sin(theta);
    dz = -d * Math.cos(theta);
  } else if (A && B && A.floor === B.floor) {
    const [x, z] = rotate(
      [(B.x - A.x) * 0.01 * (sa[1] + sa[3]), (B.y - A.y) * 0.01 * (sa[0] + sa[2])],
      p.offset - ((A.offset ?? 0) * Math.PI) / 180,
    );
    dx = x;
    dz = z;
  }
  const pin: Capture = { id: b.id, x: p.x + dx, z: p.z + dz, offset, quality: 0, approx: true };
  return { dest: b, pin };
}

// Estimate a single footprint from camera-relative wall planes. Fit the
// consensus only after registering views. A wall cannot cut through a
// confirmed camera. Preserve a measured recess when the observations fit it.
export function sharedOutline(source: View, pos: Map<View, Capture>): View {
  if (pos.size <= 1) return source;
  const all = Array.from(pos.values());
  const contains = all.every(p => covers(source.outline, p.x, p.z));
  if (contains && source.outline.length > 4) return source;
  const planes = Array.from(pos, ([view, p]) => {
    const k = Math.round(turn(p.offset - view.angle) / Q);
    const axes = [-p.z, p.x, p.z, -p.x];
    const walls = view.sides.map((_, i) => view.sides[(i - k + 8) % 4] + axes[i]);
    return { p, axes, walls, view, k };
  });
  const sides = source.sides.map((base, i) => {
    const limit = Math.max(...planes.map(o => o.axes[i])) + 0.14;
    const valid = planes.filter(o => !o.p.approx && o.walls[i] > limit);
    if (!valid.length) {
      const closest = planes.slice().sort((a, b) => b.axes[i] - a.axes[i])[0];
      return Math.max(limit + 0.1, Math.min(closest.walls[i], limit + Math.max(1.15, base * 0.48)));
    }
    const candidates = valid.map(o => o.walls[i]);
    // A horizontal strip on a wall can dominate actual ceiling corners.
    // Its inferred distance scales too quickly as the camera moves. Fit
    // that scale across stations, then require independent floor evidence
    // at the corrected boundary before changing the shared outline.
    if (valid.length >= 3 && Math.max(...candidates) - Math.min(...candidates) > 1.35) {
      const axis = valid.map(o => o.axes[i]);
      const dist = valid.map((o, j) => o.walls[i] - axis[j]);
      const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
      const x = mean(axis),
        y = mean(dist);
      const variance = mean(axis.map(a => (a - x) ** 2));
      const slope = mean(axis.map((a, j) => (x - a) * (dist[j] - y))) / Math.max(0.001, variance);
      const error = mean(axis.map((a, j) => (dist[j] - y + slope * (a - x)) ** 2));
      if (
        variance > 0.12 &&
        slope > 1.65 &&
        slope < 4 &&
        error < 0.19 &&
        error < 0.16 * slope * slope * variance
      ) {
        const predicted = x + y / slope;
        let best = 0,
          plane = 0;
        for (let j = -15; j <= 15; j++) {
          const at = predicted + j * 0.034;
          if (at < limit + 0.18) continue;
          let score = 0,
            peak = 0,
            support = 0;
          for (const o of valid) {
            const a = o.view.junction?.((i - o.k + 8) % 4, at - o.axes[i]);
            if (!a) continue;
            if (a.bottom >= 14) support++;
            score += a.bottom / (55 + a.bottom);
            peak = Math.max(peak, a.bottom);
          }
          score -= Math.abs(j) * 0.01;
          if (peak >= 155 && support >= 2 && score > best) {
            best = score;
            plane = at;
          }
        }
        if (best > 0.86) return plane;
      }
    }
    const center = candidates.length === 2 && base >= limit ? base : median(candidates);
    const near = candidates.filter(d => Math.abs(d - center) < Math.max(0.28, 0.13 * center));
    return Math.max(limit, near.length ? near.reduce((s, x) => s + x, 0) / near.length : center);
  });
  const [a, b, c, d] = sides;
  const outline: XY[] = [
    [b, -a],
    [b, c],
    [-d, c],
    [-d, -a],
  ];
  return { ...source, sides, outline };
}
