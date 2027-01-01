// Sparse spherical bundle adjustment for a single level. All distances use
// the floor registration's scale. A photo on its own cannot supply that scale.
import type { Station, Baseline } from "./survey";
import { turn } from "./vision";

type Feature = Baseline["matches"][number]["a"];
type Ray = { i: number; f: Feature };
type Vector = [number, number, number];
type Track = { rays: Ray[]; p: Vector };

// A positive definite solve. Singular configurations keep the initial fit.
function solve(A: Float64Array, b: Float64Array) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      if (i === j && !(s > 1e-11)) return;
      A[i * n + j] = i === j ? Math.sqrt(s) : s / A[j * n + j];
    }
    for (let k = 0; k < i; k++) b[i] -= A[i * n + k] * b[k];
    b[i] /= A[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < n; k++) b[i] -= A[k * n + i] * b[k];
    b[i] /= A[i * n + i];
  }
  return b;
}
function basis(c: Station, f: Feature): Vector {
  const a = c.offset + f.x;
  return [Math.sin(a) * Math.cos(f.y), Math.sin(f.y), -Math.cos(a) * Math.cos(f.y)];
}
function seed(a: Station, b: Station, f: Feature, g: Feature) {
  const u = basis(a, f),
    v = basis(b, g),
    dx = b.x - a.x,
    dz = b.z - a.z;
  const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2],
    div = 1 - dot * dot;
  if (div < 0.022) return;
  const m = dx * u[0] + dz * u[2],
    n = dx * v[0] + dz * v[2];
  const d = (m - dot * n) / div,
    e = (m * dot - n) / div;
  if (Math.min(d, e) < 0.35 || Math.max(d, e) > 10.5) return;
  const err = Math.hypot(d * u[0] - e * v[0] - dx, d * u[2] - e * v[2] - dz, d * u[1] - e * v[1]) / (d + e);
  const h = (d * u[1] + e * v[1]) / 2;
  if (err > 0.021 || h < -1.61 || h > 1.86) return;
  const p: Vector = [(a.x + d * u[0] + b.x + e * v[0]) / 2, h, (a.z + d * u[2] + b.z + e * v[2]) / 2];
  return { p, err };
}
function tracks(initial: Station[], edges: Baseline[]) {
  const ids = new Map(initial.map((c, i) => [c.id, i]));
  const links = edges
    .flatMap(edge => {
      const i = ids.get(edge.a.id)!,
        j = ids.get(edge.b.id)!;
      if (Math.abs(turn(initial[j].offset - initial[i].offset - edge.az)) > 0.14) return [];
      return edge.matches.flatMap(({ a, b }) => {
        const p = seed(initial[i], initial[j], a, b);
        return p ? [{ ...p, i, j, a, b }] : [];
      });
    })
    .sort((a, b) => a.err - b.err);
  const assigned = new Map<Feature, Track>();
  for (const { p, i, j, a, b } of links) {
    const left = assigned.get(a),
      right = assigned.get(b);
    if (left && right && left === right) continue;
    const l = left?.rays ?? [{ i, f: a }],
      r = right?.rays ?? [{ i: j, f: b }];
    if (l.some(u => r.some(v => v.i === u.i))) continue;
    if ([left, right].some(t => t && Math.hypot(t.p[0] - p[0], t.p[1] - p[1], t.p[2] - p[2]) > 0.38))
      continue;
    const track = { p: left?.p ?? right?.p ?? p, rays: l.concat(r) };
    for (const ray of track.rays) assigned.set(ray.f, track);
  }
  return [...new Set(assigned.values())];
}

const sigma = 0.009; // roughly one source pixel in the working panorama
function cost(cs: Station[], ts: Track[], orig: Station[]) {
  let sum = 0;
  for (const t of ts)
    for (const { i, f } of t.rays) {
      const c = cs[i],
        dx = t.p[0] - c.x,
        dy = t.p[1],
        dz = t.p[2] - c.z;
      const v = basis(c, f),
        d = Math.hypot(dx, dy, dz);
      const cos = (dx * v[0] + dy * v[1] + dz * v[2]) / d;
      sum += Math.log1p((2 * Math.max(0, 1 - cos)) / sigma ** 2);
    }
  for (const [i, c] of cs.entries()) {
    const a = orig[i];
    sum += ((c.x - a.x) / 0.062) ** 2 + ((c.z - a.z) / 0.062) ** 2 + ((c.offset - a.offset) / 0.016) ** 2;
  }
  return sum;
}
function step(cs: Station[], ts: Track[], orig: Station[], damping: number) {
  const n = 3 * cs.length,
    A = new Float64Array(n * n),
    b = new Float64Array(n);
  // Eliminate each 3-D landmark locally. The only dense matrix left has
  // three coordinates per station, independent of the number of features.
  const back: { idx: number[]; rows: Float64Array[]; gc: Float64Array }[] = [];
  for (const t of ts) {
    const C = new Float64Array(9),
      g = new Float64Array(3);
    const B = new Float64Array(t.rays.length * 9),
      idx: number[] = [];
    for (const [j, { i, f }] of t.rays.entries()) {
      const c = cs[i],
        dx = t.p[0] - c.x,
        dz = t.p[2] - c.z,
        dy = t.p[1];
      const sn = Math.sin(c.offset + f.x),
        co = Math.cos(c.offset + f.x),
        se = Math.sin(f.y),
        ce = Math.cos(f.y);
      const d2 = dx * dx + dy * dy + dz * dz;
      const q = sn * dx - co * dz,
        e = co * dx + sn * dz,
        h = se * q - ce * dy;
      const weight = 1 / (sigma * sigma * d2 + e * e + h * h);
      idx.push(3 * i, 3 * i + 1, 3 * i + 2);
      const add = (res: number, U: Vector, V: Vector) => {
        for (let k = 0; k < 3; k++) {
          b[i * 3 + k] -= weight * U[k] * res;
          g[k] -= weight * V[k] * res;
          for (let a = 0; a < 3; a++) {
            A[(3 * i + k) * n + 3 * i + a] += weight * U[k] * U[a];
            B[9 * j + k * 3 + a] += weight * U[k] * V[a];
            C[3 * k + a] += weight * V[k] * V[a];
          }
        }
      };
      add(e, [-co, -sn, -q], [co, 0, sn]);
      add(h, [-se * sn, se * co, se * e], [se * sn, -ce, -se * co]);
    }
    for (let k = 0; k < 3; k++) C[k * 3 + k] += damping * (1 + C[k * 3 + k]);
    const gc = solve(C.slice(), g);
    if (!gc) return;
    const rows = [];
    for (let j = 0; j < idx.length; j++) {
      const k = idx[j],
        r = solve(C.slice(), B.slice(3 * j, 3 * j + 3));
      if (!r) return;
      rows.push(r);
      for (let a = 0; a < 3; a++) b[k] -= B[3 * j + a] * gc[a];
      for (let i = 0; i < idx.length; i++)
        A[k * n + idx[i]] -= r[0] * B[3 * i] + r[1] * B[3 * i + 1] + r[2] * B[3 * i + 2];
    }
    back.push({ idx, rows, gc });
  }
  for (const [i, c] of cs.entries()) {
    const o = orig[i];
    for (const [j, delta] of [c.x - o.x, c.z - o.z, c.offset - o.offset].entries()) {
      const k = 3 * i + j,
        prior = 1 / (j === 2 ? 0.016 : 0.062) ** 2;
      A[k * n + k] += prior + damping * (A[k * n + k] + 1);
      b[k] -= prior * delta;
    }
  }
  const d = solve(A, b);
  if (!d) return;
  const next = cs.map((c, i) => ({
    ...c,
    x: c.x + d[3 * i],
    z: c.z + d[3 * i + 1],
    offset: c.offset + d[3 * i + 2],
  }));
  const points = ts.map((t, i) => {
    const { idx, rows, gc } = back[i];
    const p = t.p.slice() as Vector;
    for (let k = 0; k < 3; k++) {
      p[k] += gc[k];
      for (let j = 0; j < idx.length; j++) p[k] -= rows[j][k] * d[idx[j]];
    }
    return { rays: t.rays, p };
  });
  return { next, points };
}
export function adjust(initial: Station[], edges: Baseline[]) {
  let cs = initial,
    ts = tracks(cs, edges);
  if (ts.length < cs.length * 6) return;
  let damping = 0.002;
  const before = cost(cs, ts, initial);
  let value = before;
  for (let it = 0; it < 12; it++) {
    const fit = step(cs, ts, initial, damping);
    if (!fit) break;
    const v = cost(fit.next, fit.points, initial);
    if (v >= value || !Number.isFinite(v)) {
      damping *= 8;
      continue;
    }
    cs = fit.next;
    ts = fit.points;
    const improvement = value - v;
    value = v;
    if (improvement < 0.0001) break;
    damping = Math.max(1e-6, damping * 0.35);
  }
  if (
    value >= before * 0.98 ||
    cs.some(
      (c, i) =>
        Math.hypot(c.x - initial[i].x, c.z - initial[i].z) > 0.145 ||
        Math.abs(c.offset - initial[i].offset) > 0.037,
    )
  )
    return;
  return { stations: cs, before, after: value, tracks: ts.length };
}
