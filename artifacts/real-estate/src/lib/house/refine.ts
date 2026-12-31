import { covers, clamp, type Space, type XY } from "./geometry";
import { validBlock, type Block } from "./atlas";
import type { Observation } from "./fusion";

const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];
const tone = (value: number) => ((value >>> 16) + 2 * ((value >> 8) & 255) + (value & 255)) / 4;
const colour = (v: number[]) =>
  (median(v.map(n => n >>> 16)) << 16) |
  (median(v.map(n => (n >>> 8) & 255)) << 8) |
  median(v.map(n => n & 255));

// Use the same angular samples as the depth field. No extra image fetches.
function sample(s: Observation, x: number, y: number, z: number) {
  const c = s.camera,
    k = 128 / Math.PI;
  const u = Math.floor(128 + (Math.atan2(x - c.x, c.z - z) - c.offset) * k);
  const v = Math.floor(64 - Math.atan2(y - c.y, Math.hypot(x - c.x, z - c.z)) * k);
  const i = (clamp(v, 0, 127) * 256 + (((u % 256) + 256) % 256)) * 3;
  return (s.rgb[i] << 16) | (s.rgb[i + 1] << 8) | s.rgb[i + 2];
}

function safe(b: Block, room: Space, shots: Observation[]) {
  if (!validBlock(b, room.height)) return false;
  for (const x of [b[0], b[2]]) for (const z of [b[1], b[3]]) if (!covers(room.walls, x, z)) return false;
  if (room.walls.some(([x, z]) => x > b[0] && z > b[1] && x < b[2] && z < b[3])) return false;
  return shots.every(
    ({ camera: c }) => Math.hypot(clamp(c.x, b[0], b[2]) - c.x, clamp(c.z, b[1], b[3]) - c.z) > 0.21,
  );
}

// Look for a continuous high-contrast front edge below a light horizontal
// surface. The two ends must be supported independently. Project back onto
// the perpendicular plane to measure any raised, lighter sections. Keep the
// original reconstruction if the room, silhouette or second view disagrees.
function profile(room: Space, shots: Observation[], base: Block, split: Block[]): Block[] | null {
  if (split.length !== 2 || base[4] < 0.36 || base[4] > 1.04 || tone(base[7]) < 115) return null;
  const u = split[0][2] === base[2] ? 1 : 0,
    v = 1 - u;
  const seam = (split[0][u + 2] + split[1][u]) / 2;
  const h = base[4],
    span = base[u + 2] - base[u];
  if (span < 1.6 || base[v + 2] - base[v] < 0.8) return null;
  const candidates = room.walls.flatMap((p, i) => {
    const q = room.walls[(i + 1) % room.walls.length];
    if (p[v] !== q[v] || Math.min(p[u], q[u]) > base[u] + 0.07 || Math.max(p[u], q[u]) < base[u + 2] - 0.07)
      return [];
    const sign = p[v] > base[v + 2] ? 1 : -1;
    const distance = sign > 0 ? p[v] - base[v + 2] : base[v] - p[v];
    return distance >= 0 && distance < 0.65 ? [{ sign, distance, wall: sign * p[v] }] : [];
  });
  if (!candidates.length) return null;
  const { sign, wall } = candidates.sort((a, b) => a.distance - b.distance)[0];
  const fixed = (s: Observation) => [s.camera.x, s.camera.z];
  const xyz = (a: number, b: number): XY => (u ? [b * sign, a] : [a, b * sign]);
  const front = sign > 0 ? base[v] : -base[v + 2];
  const pixel = (s: Observation, a: number, b: number, y: number) => {
    const [x, z] = xyz(a, b);
    return sample(s, x, y, z);
  };
  const faces = shots.filter(
    s => sign * fixed(s)[v] < front - 0.17 && Math.abs(fixed(s)[u] - seam) < span * 0.95,
  );
  if (faces.length < 2) return null;
  const sweep = (s: Observation) => {
    const cuts: { a: number; d: number; light: number; dark: number }[] = [];
    const camera = fixed(s)[v] * sign;
    for (let a = base[u] - 0.12; a < base[u + 2] + 0.12; a += 0.045) {
      let best = 60,
        hit: (typeof cuts)[number] | undefined;
      for (let d = Math.max(front - 1.2, camera + 0.22); d < front + 0.27; d += 0.02) {
        const light = pixel(s, a, d + 0.064, h),
          dark = pixel(s, a, d - 0.055, h);
        const score = tone(light) - tone(dark);
        if (score > best && tone(light) > 123 && tone(dark) < 105) {
          hit = { a, d, light, dark };
          best = score;
        }
      }
      if (hit) cuts.push(hit);
    }
    return { s, cuts };
  };
  const strength = (f: ReturnType<typeof sweep>) =>
    f.cuts.length / (1 + Math.abs(fixed(f.s)[u] - seam) / span);
  const evidence = faces.map(sweep).sort((a, b) => strength(b) - strength(a));
  const { s, cuts } = evidence[0];
  if (cuts.length * 0.045 < span * 0.47 || evidence[1].cuts.length < 5) return null;
  const output: Block[] = [];
  for (const side of [-1, 1]) {
    const part = cuts.filter(t => (t.a - seam) * side > 0.035);
    if (part.length < 7) return null;
    const edge = median(part.map(t => t.d));
    const support = part.filter(t => Math.abs(t.d - edge) < 0.115);
    if (support.length < 7 || wall - edge < 1.22 || wall - edge > 2.9) return null;
    if (
      !evidence
        .slice(1)
        .some(
          view =>
            view.cuts.filter(t => (t.a - seam) * side > 0.035 && Math.abs(t.d - edge) < 0.35).length >= 3,
        )
    )
      return null;
    const last = support[side < 0 ? 0 : support.length - 1].a;
    const far = Math.min(
      Math.abs(last - seam) + 0.065,
      Math.abs((side < 0 ? base[u] : base[u + 2]) - seam) + 0.06,
    );
    if (far < 0.7 || far > 1.92) return null;
    const a0 = seam + (side < 0 ? -far : 0.052),
      a1 = seam + (side < 0 ? -0.052 : far);
    const light = colour(support.map(t => t.light)),
      dark = colour(support.map(t => t.dark));
    // Estimate the material boundary on the front face. The bottom of a
    // draped cover often has a strong edge which is distinct from the top.
    const transitions: number[] = [];
    for (const t of support) {
      for (let y = 0.09; y < h; y += 0.025) {
        const above = tone(pixel(s, t.a, edge + 0.055, y + 0.03)),
          below = tone(pixel(s, t.a, edge + 0.055, y - 0.04));
        if (above - below > 40 && above > 110) {
          transitions.push(y);
          break;
        }
      }
    }
    const mid = clamp(transitions.length ? median(transitions) : h * 0.5, h * 0.24, h * 0.59);
    const add = (
      a: number,
      b: number,
      c: number,
      d: number,
      top: number,
      bottom: number,
      r: number,
      rgb: number,
      mask: number,
    ) => {
      const p = xyz(a, c),
        q = xyz(b, d);
      output.push([
        Math.min(p[0], q[0]),
        Math.min(p[1], q[1]),
        Math.max(p[0], q[0]),
        Math.max(p[1], q[1]),
        top,
        bottom,
        r,
        rgb,
        mask,
      ]);
    };
    add(a0 + 0.025, a1 - 0.025, edge + 0.038, wall - 0.04, mid, 0, 0.024, dark, 30);
    add(a0, a1, edge, wall - 0.025, h, mid, 0.078, light, 31);

    const rise: { a: number; y: number; colour: number }[] = [];
    const plane = wall - 0.2;
    for (let a = a0 + 0.055; a < a1 - 0.04; a += 0.035) {
      let best = 56,
        hit: (typeof rise)[number] | undefined;
      for (let y = h + 0.24; y < Math.min(room.height - 0.12, h + 0.8); y += 0.025) {
        const cloth = pixel(s, a, plane, y - 0.095),
          bg = pixel(s, a, plane, y + 0.065);
        const diff = tone(cloth) - tone(bg);
        if (diff > best && tone(cloth) > 113 && tone(bg) < 98) {
          best = diff;
          hit = { a, y, colour: cloth };
        }
      }
      if (hit) rise.push(hit);
    }
    if (rise.length < 7) return null;
    const peak = median(rise.map(t => t.y));
    const visible = rise.filter(t => Math.abs(t.y - peak) < 0.108);
    if (visible.length < 7) return null;
    const lo = visible[0].a - 0.025,
      hi = visible[visible.length - 1].a + 0.025;
    if (hi - lo < 0.26 || hi - lo > 0.9 * (a1 - a0) || visible.length * 0.035 < (hi - lo) * 0.61) return null;
    const cloth = colour(visible.map(t => t.colour));
    const thick = clamp((peak - h) * 0.42, 0.1, 0.27);
    add(lo, hi, wall - 0.03 - thick, wall - 0.03, peak, h - 0.008, thick * 0.47, cloth, 31);
  }
  return output.every(b => safe(b, room, shots)) ? output : null;
}

function clearPath(b: Block, shots: Observation[]) {
  for (const [j, { camera: p }] of shots.entries())
    for (let k = 0; k < j; k++) {
      const q = shots[k].camera;
      if (Math.hypot(q.x - p.x, q.z - p.z) > 3.05) continue;
      for (let i = 1; i < 12; i++) {
        const x = p.x + ((q.x - p.x) * i) / 12,
          z = p.z + ((q.z - p.z) * i) / 12;
        if (x > b[0] - 0.09 && x < b[2] + 0.09 && z > b[1] - 0.09 && z < b[3] + 0.09) return false;
      }
    }
  return true;
}

// Flat floor shadows and the tripod nadir can produce short, bright solids.
// Require a visible boundary on at least one front-facing side of such slabs.
function silhouette(b: Block, shots: Observation[]) {
  if (tone(b[7]) < 112) return true;
  let seen = 0;
  for (const s of shots) {
    const c = [s.camera.x, s.camera.z];
    for (const i of [0, 1]) {
      const sign = c[i] < b[i] ? 1 : -1,
        d = sign > 0 ? b[i] : b[i + 2];
      if ((d - c[i]) * sign < 0.25 || (d - c[i]) * sign > 2.8) continue;
      if (Math.abs(c[1 - i] - clamp(c[1 - i], b[1 - i], b[3 - i])) > (d - c[i]) * sign * 0.8) continue;
      let support = 0;
      for (let k = 1; k <= 10; k++) {
        const t = b[1 - i] + ((b[3 - i] - b[1 - i]) * k) / 11;
        const get = (height: number) => tone(sample(s, i ? t : d, height, i ? d : t));
        if (Math.abs(get(b[4] * 0.32) - get(b[4] + 0.04)) > 36) support++;
      }
      if (support >= 6) {
        if (++seen >= 2) return true;
        break;
      }
    }
  }
  return false;
}

// A narrow support parallel to a wall is often shallower than the depth
// estimate. Track its long straight lip in a frontal photo, with another
// viewpoint checking that this side is visible at the recovered height.
function ledge(b: Block, room: Space, shots: Observation[]): Block[] | null {
  const u = b[2] - b[0] > b[3] - b[1] ? 0 : 1,
    v = 1 - u;
  const length = b[u + 2] - b[u],
    depth = b[v + 2] - b[v],
    centre = (b[u] + b[u + 2]) / 2;
  if (length < 1.7 || depth > 0.81 || b[4] < 0.48 || b[4] > 1.18) return null;
  for (const [i, p] of room.walls.entries()) {
    const q = room.walls[(i + 1) % room.walls.length];
    if (p[v] !== q[v] || (centre - p[u]) * (centre - q[u]) >= 0) continue;
    const sign = p[v] < b[v] ? 1 : -1;
    if (Math.abs(p[v] - (sign > 0 ? b[v] : b[v + 2])) > 0.18) continue;
    const along = ({ camera: c }: Observation) => (u ? c.z : c.x);
    const across = ({ camera: c }: Observation) => sign * ((u ? c.x : c.z) - p[v]);
    const views = shots.filter(
      s => across(s) > depth + 0.105 && across(s) < 3.6 && Math.abs(along(s) - centre) < length * 0.85,
    );
    if (views.length < 2) continue;
    const pixel = (s: Observation, t: number, d: number, h: number) => {
      const a = p[v] + d * sign;
      return sample(s, u ? a : t, h, u ? t : a);
    };
    const stations = Array.from({ length: 19 }, (_, i) => b[u] + (length * (i + 1)) / 20);
    let best = 0,
      lip = 0,
      height = 0;
    for (let h = Math.max(0.42, b[4] - 0.15); h <= b[4] + 0.22; h += 0.025) {
      for (let d = Math.max(0.19, depth - 0.22); d <= depth + 0.12; d += 0.024) {
        let hits = 0,
          sum = 0;
        for (const s of views) {
          let count = 0,
            score = 0;
          for (const t of stations) {
            const a = tone(pixel(s, t, d, h + 0.052)),
              m = tone(pixel(s, t, d, h - 0.05));
            if (a - m < 28 || a < 105) continue;
            count++;
            score += Math.min(78, a - m);
          }
          if (count > 6) {
            hits++;
            sum += score;
          }
        }
        const grade = sum / (1 + Math.abs(d - depth) * 0.36 + Math.abs(h - b[4]) * 0.52);
        if (hits >= 2 && grade > best) {
          best = grade;
          lip = d;
          height = h;
        }
      }
    }
    if (best < 880) continue;
    const nearest = views.sort((a, b) => Math.abs(along(a) - centre) - Math.abs(along(b) - centre))[0];
    const cap = colour(stations.map(t => pixel(nearest, t, lip * 0.75, height + 0.04)));
    const panel = colour(stations.map(t => pixel(nearest, t, lip, height - 0.16)));
    if (tone(cap) - tone(panel) < 24) continue;
    const top: Block = [...b],
      front: Block = [...b];
    const edge = sign > 0 ? v + 2 : v;
    top[edge] = p[v] + sign * lip;
    top[4] = height;
    top[5] = height - 0.055;
    top[6] = 0.012;
    top[7] = cap;
    top[8] = 1;
    front[edge] = top[edge] - 0.032 * sign;
    front[4] = top[5];
    front[6] = 0.012;
    front[7] = panel;
    if (safe(front, room, shots) && safe(top, room, shots)) return [front, top];
  }
  return null;
}

export function refine(
  room: Space,
  shots: Observation[],
  blocks: Block[],
  split: (b: Block) => Block[],
): Block[] {
  const detailed: Block[] = [],
    rest: Block[] = [];
  for (const b of blocks) {
    const parts = split(b);
    let fitted = profile(room, shots, b, parts);
    // Coarse depth on a small device can lock onto the lower support.
    // Reproject the same measured footprint at neighbouring depth bands.
    // Accept a new height only if the seam and BOTH silhouettes survive.
    if (
      !fitted &&
      tone(b[7]) > 118 &&
      Math.min(b[2] - b[0], b[3] - b[1]) > 0.8 &&
      Math.max(b[2] - b[0], b[3] - b[1]) > 1.6
    ) {
      for (const delta of [0.16, -0.16, 0.08, -0.08, 0.24]) {
        const trial: Block = [...b];
        trial[4] += delta;
        if (trial[4] < 0.42 || trial[4] > 0.98) continue;
        fitted = profile(room, shots, trial, split(trial));
        if (fitted) break;
      }
    }
    if (fitted) detailed.push(...fitted);
    else if (safe(b, room, shots) && (b[4] > 0.64 || (clearPath(b, shots) && silhouette(b, shots))))
      rest.push(...(ledge(b, room, shots) ?? parts));
  }
  return [
    ...detailed,
    ...rest.filter(
      b =>
        !detailed.some(
          d =>
            Math.min(d[2], b[2]) - Math.max(d[0], b[0]) > 0.012 &&
            Math.min(d[3], b[3]) - Math.max(d[1], b[1]) > 0.012,
        ),
    ),
  ];
}
