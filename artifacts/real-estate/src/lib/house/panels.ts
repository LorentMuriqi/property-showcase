import { TAU, clamp, covers, type Space } from "./geometry";
import { W, H, type Shot } from "./field";
import type { Volume } from "./volume";

type Bound = { x: number; z: number; rx: number; rz: number; top: number; bottom: number };
type View = Shot & { gray: Uint8Array };
type Profile = { score: number; view: number; support: number };

// A level surface next to narrow upright panels is a common failure of
// monocular depth. Test the top edge of each panel back in the panoramas.
// Screen-space lengths vary with range. Require a real depth observation
// together with an edge, not just a bright stripe in one of the photos.
function response(views: View[], x: number, z: number, h: number, alongX: boolean): Profile {
  let score = 0,
    view = -1,
    other = 0;
  for (const [i, t] of views.entries()) {
    const dx = x - t.c.x,
      dz = z - t.c.z,
      r = Math.hypot(dx, dz);
    const incidence = Math.abs(alongX ? dz : dx) / r;
    if (r < 0.36 || r > 4.55 || incidence < 0.34) continue;
    let support = 0,
      total = 0;
    const rows = new Float32Array(7);
    for (let k = -5; k <= 5; k++) {
      const px = dx + (alongX ? 0.036 * k : 0),
        pz = dz + (alongX ? 0 : 0.036 * k);
      const u = Math.floor((1.5 + (Math.atan2(px, -pz) - t.c.offset) / TAU) * W) % W;
      const q = Math.hypot(px, pz),
        v = Math.floor((0.5 + Math.atan2(t.c.y - h, q) / Math.PI) * H);
      if (v < 6 || v >= H - 7) continue;
      const d = t.depth[(v + 2) * W + u],
        diff = Math.abs(Math.hypot(q, t.c.y - h) - d);
      if (!d || diff > 0.31 + 0.22 * r) continue;
      const w = 1 / (1 + (diff / (0.18 + 0.12 * r)) ** 2);
      support += w;
      total++;
      for (let j = 0; j < 7; j++) {
        const a = (v + j - 3) * W + u;
        const c = t.gray[a + W] - t.gray[a - W];
        rows[j] += w * clamp(c, -70, 70);
      }
    }
    if (support < 3 || total < 6) continue;
    const value = (Math.max(...rows.map(Math.abs)) / 11) * Math.min(1, incidence * 1.65);
    if (value > score) {
      other = score;
      score = value;
      view = i;
    } else other = Math.max(other, value);
  }
  return { score: score + 0.58 * other, view, support: other };
}

function quantile(list: number[], p: number) {
  return list[Math.floor((list.length - 1) * p)];
}
export function fitPanels(
  room: Space,
  v: Volume,
  heights: Float32Array,
  shots: Shot[],
  photos: Uint8Array[],
) {
  if (shots.length < 3 || photos.length !== shots.length || photos.some(t => !t || t.length !== W * H))
    return 0;
  const views = shots.map((t, i) => ({ ...t, gray: photos[i] }));
  const { w, h, ny, dx, dz, x0, z0, dy, field } = v,
    plane = w * h;
  const seen = new Uint8Array(plane);
  let fitted = 0;
  for (let start = 0; start < plane; start++) {
    if (seen[start] || heights[start] < 0.66) continue;
    const component = [start];
    seen[start] = 1;
    for (const k of component)
      for (const i of [k - 1, k + 1, k - w, k + w]) {
        if (!seen[i] && heights[i] >= 0.66) {
          seen[i] = 1;
          component.push(i);
        }
      }
    const area = dx * dz * component.length;
    if (area < 0.6 || area > 8) continue;
    const values = component.map(i => heights[i]).sort((a, b) => a - b);
    const y = quantile(values, 0.45);
    if (y < 0.68 || y > 1.08 || quantile(values, 0.87) - quantile(values, 0.14) > 0.13) continue;
    const stats = (f: (k: number) => number) => {
      const a = component.map(f).sort((x, y) => x - y);
      const lo = quantile(a, 0.045),
        hi = quantile(a, 0.955);
      return { mid: (lo + hi + quantile(a, 0.5)) / 3, width: hi - lo };
    };
    const X = stats(i => x0 + (i % w) * dx),
      Z = stats(i => z0 + Math.floor(i / w) * dz);
    const longX = X.width > Z.width,
      short = longX ? Z : X,
      long = longX ? X : Z;

    // In local coordinates, u follows the long axis and v the short axis.
    const at = (u: number, v: number) => [X.mid + (longX ? u : v), Z.mid + (longX ? v : u)] as const;
    const centerY = clamp(y - 0.035, 0.65, 0.92);
    const shoulder = clamp(short.width * 0.459, 0.68, 1.09);
    const span = long.width / 2;
    const safe = (x: number, z: number) =>
      covers(room.walls, x, z) && shots.every(t => Math.hypot(t.c.x - x, t.c.z - z) > 0.29);
    const lookup = (u: number, v: number) => {
      const [x, z] = at(u, v),
        i = Math.round((x - x0) / dx),
        j = Math.round((z - z0) / dz);
      return i < 0 || i >= w || j < 0 || j >= h ? 0 : heights[i + j * w];
    };
    // Preserve the step of a long horizontal seat below a high backrest.
    // Use the distribution of observations on both sides to distinguish
    // a genuine step from a continuous, sloping surface.
    if (
      short.width > 0.39 &&
      short.width < 1.12 &&
      long.width > 0.76 &&
      long.width < 3.55 &&
      area / (long.width * short.width) > 0.78
    ) {
      const bands = [-1, 1]
        .map(sign => {
          const low: number[] = [];
          let full = 0;
          for (let i = -8; i <= 8; i++) {
            const u = (i * long.width) / 20;
            if (lookup(u, 0) > 0.645) full++;
            for (const q of [0.105, 0.2, 0.31]) {
              const a = lookup(u, sign * (0.5 * short.width + q));
              if (a > 0.345 && a < 0.645) low.push(a);
            }
          }
          return { sign, full, low: low.sort((x, y) => x - y) };
        })
        .sort((a, b) => b.low.length - a.low.length);
      const { sign, full, low } = bands[0];
      if (full >= 13 && low.length >= 27 && bands[1].low.length < 10 && y <= 0.95) {
        const depth = clamp(short.width + 0.36, 0.87, 1.18);
        const lower = clamp(quantile(low, 0.24) - 0.025, 0.37, 0.57);
        const back = -short.width * 0.5,
          front = back + depth;
        const side = Math.min(long.width * 0.525, span + 0.095);
        const tall = clamp(quantile(values, 0.86) + 0.052, 0.71, 1.14);
        const neighbours = views.filter(({ c }) => Math.hypot(c.x - X.mid, c.z - Z.mid) < 4.9);
        if (
          neighbours.length < 2 ||
          ![-1, 1].every(s => [back, front].every(t => safe(...at(s * side, t * sign))))
        )
          continue;
        const bandDepth = clamp(short.width * 0.56, 0.24, 0.425);
        for (let j = 2; j < h - 2; j++)
          for (let i = 2; i < w - 2; i++) {
            const x = x0 + i * dx - X.mid,
              z = z0 + j * dz - Z.mid;
            const len = Math.abs(longX ? x : z),
              r = (longX ? z : x) * sign;
            if (len > side + 0.11 || r < back - 0.11 || r > front + 0.107) continue;
            const k = j * w + i;
            if (r > front && heights[k] > 0.65) continue;
            for (let q = 1; q < ny - 1; q++) {
              const y0 = (q - 0.5) * dy;
              const seat = Math.min(side - len, r - back, front - r, lower - y0, y0 - 0.048);
              const upright = Math.min(side - len, r - back, back + bandDepth - r, tall - y0, y0 - 0.12);
              const ridge = Math.min(
                side - len,
                len - side + 0.14,
                r - back,
                front - r,
                lower + 0.167 - y0,
                y0 - 0.18,
              );
              const edge = clamp(Math.max(seat, upright, ridge) / (dy * 0.9), -1, 1);
              const index = k + q * plane;
              field[index] = 0.9 * edge + 0.1 * field[index];
            }
          }
        fitted++;
        continue;
      }
    }
    // Fit a continuous horizontal work surface using a robust cross-section
    // above its detected edge. A foreground object seen from only one
    // direction is insufficient to replace the measured volume.
    if (area >= 0.68 && area < 3.22 && short.width > 0.5 && y > 0.81 && long.width < 2.95) {
      const solid: Bound[] = [];
      if (y > 0.915 && short.width > 0.73) {
        const Xs: number[] = [],
          Zs: number[] = [],
          directions = new Set<number>();
        for (const [i, { depth, c }] of views.entries()) {
          for (let j = H / 2; j < H / 2 + 26; j++)
            for (let k = 0; k < W; k += 2) {
              const e = (0.5 - (j + 0.5) / H) * Math.PI,
                d = depth[j * W + k],
                h = c.y + d * Math.sin(e);
              if (h < y + 0.045 || h > y + 0.225 || d < 0.38 || d > 3.35) continue;
              const a = ((k + 0.5) / W - 0.5) * TAU + c.offset;
              const x = c.x + d * Math.sin(a) * Math.cos(e),
                z = c.z - d * Math.cos(a) * Math.cos(e);
              if (Math.abs(x - X.mid) > X.width * 0.5 + 0.25 || Math.abs(z - Z.mid) > Z.width * 0.5 + 0.25)
                continue;
              Xs.push(x);
              Zs.push(z);
              directions.add(i);
            }
        }
        if (directions.size >= 2 && Xs.length >= 70) {
          Xs.sort((a, b) => a - b);
          Zs.sort((a, b) => a - b);
          const x0 = quantile(Xs, 0.125),
            x1 = quantile(Xs, 0.885),
            z0 = quantile(Zs, 0.125),
            z1 = quantile(Zs, 0.885);
          if (
            Math.max(x1 - x0, z1 - z0) > 1.22 * Math.min(x1 - x0, z1 - z0) &&
            Math.min(x1 - x0, z1 - z0) > 0.33
          ) {
            solid.push({
              x: (x0 + x1) / 2,
              z: (z0 + z1) / 2,
              rx: (x1 - x0) / 2,
              rz: (z1 - z0) / 2,
              bottom: 0,
              top: y + 0.105,
            });
          }
        }
      }
      // A corner unit has a high density of measurements along two
      // perpendicular bands. Do not bridge the hollow part of the corner.
      if (!solid.length && short.width > 0.88 && area / (long.width * short.width) < 0.85) {
        const arms = (alongX: boolean) => {
          const counts = new Map<number, number>();
          for (const k of component) {
            const id = alongX ? Math.floor(k / w) : k % w;
            counts.set(id, (counts.get(id) ?? 0) + 1);
          }
          const unit = alongX ? dx : dz,
            perp = alongX ? dz : dx;
          const rows = [...counts]
            .filter(r => r[1] * unit > 0.72 * (alongX ? X.width : Z.width))
            .map(t => t[0]);
          if (rows.length < 3) return;
          const lo = Math.min(...rows),
            hi = Math.max(...rows);
          if ((hi - lo + 1) * perp > 0.84 || rows.length / (hi - lo + 1) < 0.76) return;
          const q = (alongX ? z0 : x0) + (perp * (lo + hi)) / 2,
            m = ((hi - lo + 1) * perp) / 2;
          if (m < 0.12) return;
          const part = alongX
            ? { x: X.mid, z: q, rx: X.width * 0.49, rz: m }
            : { x: q, z: Z.mid, rx: m, rz: Z.width * 0.485 };
          solid.push({ ...part, bottom: 0, top: y });
        };
        arms(true);
        arms(false);
        if (solid.length !== 2) solid.length = 0;
      }
      if (
        solid.length &&
        solid.every(b => [-1, 1].every(s => [-1, 1].every(t => safe(b.x + s * b.rx, b.z + t * b.rz))))
      ) {
        const region = new Uint8Array(plane);
        for (const k of component)
          for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) region[k + a + w * b] = 1;
        for (let j = 2; j < h - 2; j++)
          for (let i = 2; i < w - 2; i++) {
            const x = x0 + i * dx,
              z = z0 + j * dz,
              k = j * w + i;
            if (Math.abs(x - X.mid) > X.width * 0.5 + 0.45 || Math.abs(z - Z.mid) > Z.width * 0.5 + 0.45)
              continue;
            for (let row = 1; row < ny - 1; row++) {
              const vertical = (row - 0.5) * dy;
              let d = -1;
              for (const b of solid)
                d = Math.max(
                  d,
                  Math.min(b.rx - Math.abs(x - b.x), b.rz - Math.abs(z - b.z), b.top - vertical),
                );
              if (region[k] || d > -0.05) field[k + row * plane] = clamp(d / (dy * 0.75), -1, 1);
            }
          }
        fitted++;
        continue;
      }
    }
    if (
      short.width < 1.27 ||
      short.width > 2.46 ||
      long.width < 1.8 ||
      long.width > 4.2 ||
      area / (long.width * short.width) < 0.82
    )
      continue;
    if (y > 0.94) continue;
    if (![-1, 1].every(s => [-1, 1].every(t => safe(...at(s * span, t * shoulder))))) continue;
    const ask = (u: number, v: number, end: boolean) => {
      const [x, z] = at(u, v);
      if (!safe(x, z)) return { score: 0, view: -1, support: 0, top: 0 };
      let best = { score: 0, view: -1, support: 0, top: 0 };
      for (const height of [centerY + 0.16, centerY + 0.225, centerY + 0.29]) {
        const q = response(views, x, z, height, end ? !longX : longX);
        if (q.score > best.score) best = { ...q, top: height };
      }
      return best;
    };
    const candidates = [];
    // Fit the repeated edge period by cross-checking the two long sides.
    // Limit the number of segments by the measured extent of the support.
    const max = Math.min(6, Math.floor((2 * span - 0.25) / 0.57));
    for (let n = 2; n <= max; n++)
      for (let shift = -0.22; shift <= 0.23; shift += 0.055)
        for (const pitch of [0.57, 0.65, 0.73]) {
          if (n * pitch > 2 * span - 0.06 || Math.abs(shift) + 0.5 * (n - 1) * pitch + 0.39 > span * 0.92)
            continue;
          const matches = [];
          for (let j = 0; j < n; j++) {
            const u = (j - (n - 1) / 2) * pitch + shift;
            for (const sign of [-1, 1]) matches.push({ ...ask(u, sign * shoulder, false), u, sign });
          }
          const distinct = new Set(matches.filter(m => m.score > 14).map(m => m.view));
          if (
            distinct.size < 2 ||
            matches.some(m => m.score < 10) ||
            matches.filter(m => m.support >= 5).length < 2
          )
            continue;
          const quality =
            matches.reduce((n, m) => n + Math.min(48, m.score) - 26, 0) / n - Math.abs(shift) * 19 - 1.5 * n;
          candidates.push({ matches, quality, pitch });
        }
    candidates.sort((a, b) => b.quality - a.quality);
    const best = candidates[0];
    if (!best || best.quality < 5) continue;
    const pieces: Bound[] = [];
    function part(u: number, t: number, a: number, b: number, bottom: number, top: number) {
      const [x, z] = at(u, t);
      pieces.push({ x, z, rx: longX ? a : b, rz: longX ? b : a, top, bottom });
    }
    const panelTop = quantile(
      best.matches.map(m => m.top).sort((a, b) => a - b),
      0.5,
    );
    const width = clamp(shoulder - 0.3, 0.37, 0.69);
    const length = span * 0.94;
    part(0, 0, length, width, centerY - 0.105, centerY);
    // Keep a support only in the interior where there was already mass
    // under the estimated plane. Hidden surfaces are approximations.
    const core = component.filter(k => field[k + plane * 3] > 0);
    if (core.length < 0.22 * component.length) continue;
    part(0, 0, length * 0.46, width * 0.42, 0.015, centerY - 0.056);
    function edge(u: number, t: number, sign: number, end: boolean) {
      const panel = clamp(best.pitch * 0.383, 0.208, 0.251);
      const seat = clamp(centerY * 0.57, 0.395, 0.49);
      if (!end) {
        part(u, t, panel, 0.065, seat - 0.087, panelTop);
        part(u, t - sign * 0.18, panel, 0.21, seat - 0.124, seat);
        part(u, t - sign * 0.13, panel * 0.69, 0.065, 0.014, seat - 0.09);
      } else {
        part(u, t, 0.065, panel, seat - 0.087, panelTop);
        part(u - sign * 0.18, t, 0.21, panel, seat - 0.124, seat);
        part(u - sign * 0.13, t, 0.065, panel * 0.69, 0.014, seat - 0.09);
      }
    }
    for (const m of best.matches) edge(m.u, shoulder * m.sign, m.sign, false);
    for (const sign of [-1, 1]) {
      const u = sign * (length + 0.24);
      const candidates = [-0.12, 0, 0.12]
        .flatMap(t => [-0.08, 0, 0.08].map(d => ({ ...ask(u + d, t, true), t, d })))
        .sort((a, b) => b.score - a.score);
      const q = candidates[0];
      const rise = [-0.18, -0.09, 0, 0.09, 0.18].filter(
        t => Math.max(lookup(u, t), lookup(u + sign * 0.13, t), lookup(u - 0.12 * sign, t)) > 0.57,
      );
      if (q.score > 19 && (q.support > 3 || q.score > 32 || rise.length >= 3))
        edge(u + q.d * 0.5, q.t * 0.5, sign, true);
    }
    if (pieces.some(b => ![-1, 1].every(s => [-1, 1].every(t => safe(b.x + s * b.rx, b.z + t * b.rz)))))
      continue;
    // Replace only the validated component and its narrow edge band.
    const band = new Uint8Array(w * h);
    for (const k of component)
      for (let iz = -2; iz <= 2; iz++) for (let ix = -2; ix <= 2; ix++) band[k + ix + iz * w] = 1;
    for (let j = 2; j < h - 2; j++)
      for (let i = 2; i < w - 2; i++) {
        const x = x0 + i * dx,
          z = z0 + j * dz,
          k = j * w + i;
        if (Math.abs(x - X.mid) > X.width * 0.5 + 0.56 || Math.abs(z - Z.mid) > Z.width * 0.5 + 0.56)
          continue;
        for (let row = 1; row < ny - 1; row++) {
          const vertical = (row - 0.5) * dy;
          let d = -1;
          for (const b of pieces)
            d = Math.max(
              d,
              Math.min(
                b.rx - Math.abs(x - b.x),
                b.rz - Math.abs(z - b.z),
                b.top - vertical,
                vertical - b.bottom,
              ),
            );
          const along = Math.abs(longX ? x - X.mid : z - Z.mid),
            across = Math.abs(longX ? z - Z.mid : x - X.mid);
          if (band[k] || d > -0.05 || (along < length + 0.51 && across < shoulder + 0.19))
            field[k + row * plane] = clamp(d / (dy * 0.72), -1, 1);
        }
      }
    fitted++;
  }
  return fitted;
}
