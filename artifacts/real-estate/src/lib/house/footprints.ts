import { refine } from "./refine";
import { backproject, covers, roomDepth, type Space } from "./geometry";
import { bounds, type Block } from "./atlas";
import type { Observation } from "./fusion";

// Collapse repeated depth observations onto horizontal surfaces in floor
// coordinates. No scene names, image order or room-specific rules are used.
type Vote = { view: number; y: number; r: number; g: number; b: number };
const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
export function footprints(room: Space, shots: Observation[]): Block[] {
  if (shots.length < 2) return [];
  const { left, top, right, bottom } = bounds(room);
  const cell = Math.max(0.095, (right - left) / 70, (bottom - top) / 70);
  const w = Math.floor((right - left) / cell),
    h = Math.floor((bottom - top) / cell);
  if (w < 5 || h < 5 || cell > 0.35) return [];
  const cells: Vote[][] = Array.from({ length: w * h }, () => []);
  const limit = Math.min(room.height - 0.05, room.camera.y - 0.06);
  for (const [view, shot] of shots.entries()) {
    const {
      camera,
      depth: { width, height, meters },
      rgb,
    } = shot;
    const shell = roomDepth({ ...room, camera }, width).meters;
    for (let row = Math.floor(height / 2); row < height * 0.87; row++)
      for (let col = 0; col < width; col++) {
        const i = row * width + col,
          d = meters[i];
        if (d <= 0.22 || d + 0.14 > shell[i]) continue;
        const [x, y, z] = backproject(camera, (col + 0.5) / width, (row + 0.5) / height, d);
        if (y < 0.24 || y > limit) continue;
        const ix = Math.floor((x - left) / cell),
          iz = Math.floor((z - top) / cell);
        if (ix < 0 || iz < 0 || ix >= w || iz >= h) continue;
        const group = cells[iz * w + ix];
        if (group.length >= 60) continue;
        group.push({ view, y, r: rgb[i * 3], g: rgb[i * 3 + 1], b: rgb[i * 3 + 2] });
      }
  }
  // Each camera has one vote per cell, independent of image density.
  const field = new Float32Array(w * h),
    weight = new Float32Array(w * h),
    blocked = new Uint8Array(w * h);
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i,
        x = left + (i + 0.5) * cell,
        z = top + (j + 0.5) * cell;
      if (
        shots.some(t => Math.hypot(t.camera.x - x, t.camera.z - z) < 0.28 + cell * 0.5) ||
        !covers(room.walls, x, z)
      ) {
        blocked[k] = 1;
        continue;
      }
      const buckets: number[][] = shots.map(() => []);
      for (let v = Math.max(0, j - 1); v <= Math.min(j + 1, h - 1); v++)
        for (let u = Math.max(0, i - 1); u <= Math.min(i + 1, w - 1); u++)
          for (const t of cells[v * w + u]) buckets[t.view].push(t.y);
      const levels = buckets.filter(t => t.length > 1).map(t => median(t));
      if (!levels.length) continue;
      let best: number[] = [];
      for (const y of levels) {
        const close = levels.filter(b => Math.abs(b - y) < 0.185);
        if (close.length > best.length) best = close;
      }
      if (best.length < 2 && levels.length > 1) continue;
      field[k] = median(best);
      weight[k] = (best.length >= 2 ? 1 : 0.37) * (cells[k].length ? 1 : 0.62);
    }
  // Find a continuous rectangular support in a narrow height band. Crossing
  // a camera position or an earlier object makes the span ineligible.
  const blocks: Block[] = [];
  for (let pass = 0; pass < 10; pass++) {
    let best = 0,
      choice: { x: number; z: number; r: number; b: number; y: number } | undefined;
    for (let band = 0.35; band <= limit + 0.1; band += 0.16) {
      for (let z = 0; z < h; z++) {
        const cols = new Float32Array(w);
        for (let b = z; b < h && (b - z) * cell < 3.35; b++) {
          let sum = 0,
            start = 0;
          for (let r = 0; r < w; r++) {
            const k = b * w + r;
            cols[r] += blocked[k] ? -1e4 : weight[k] && Math.abs(field[k] - band) < 0.18 ? weight[k] : -0.83;
            sum += cols[r];
            if (sum <= 0) {
              sum = 0;
              start = r + 1;
              continue;
            }
            const width = (r - start + 1) * cell,
              length = (b - z + 1) * cell;
            if (sum <= best || Math.min(width, length) < 0.38 || Math.max(width, length) > 3.5) continue;
            best = sum;
            choice = { x: start, z, r: r + 1, b: b + 1, y: band };
          }
        }
      }
    }
    if (!choice || best * cell * cell < 0.17) break;
    const { x, z, r, b, y } = choice,
      area = (r - x) * (b - z);
    const evidence: Vote[] = [],
      heights: number[] = [];
    let confirmed = 0;
    for (let v = z; v < b; v++)
      for (let u = x; u < r; u++) {
        const k = v * w + u;
        blocked[k] = 1;
        if (Math.abs(field[k] - y) > 0.18) continue;
        if (weight[k] > 0.45) confirmed++;
        heights.push(field[k]);
        for (const t of cells[k]) if (Math.abs(t.y - y) < 0.16) evidence.push(t);
      }
    if (confirmed < Math.max(7, area * 0.16) || heights.length < area * 0.63 || evidence.length < 14)
      continue;
    const x0 = left + x * cell + 0.012,
      z0 = top + z * cell + 0.012,
      x1 = left + r * cell - 0.012,
      z1 = top + b * cell - 0.012;
    if ([x0, x1].some(a => [z0, z1].some(b => !covers(room.walls, a, b)))) continue;
    const rgb =
      median(evidence.map(t => t.r)) * 65536 +
      median(evidence.map(t => t.g)) * 256 +
      median(evidence.map(t => t.b));
    blocks.push([x0, z0, x1, z1, median(heights), 0, 0.042, rgb, 31]);
  }
  // Keep the original depth result if only an isolated fragment was detected.
  const occupied = blocks.reduce((n, a) => n + (a[2] - a[0]) * (a[3] - a[1]), 0);
  return occupied >= 0.48 && occupied < 0.6 * w * h * cell * cell
    ? refine(room, shots, blocks, b => separated(b, shots))
    : [];
}

// Two adjacent surfaces at the same height can share a single support. Look
// for a narrow shadow with brighter material on BOTH sides across the width
// of the object. The second view can confirm a slightly displaced seam.
function separated(b: Block, shots: Observation[]): Block[] {
  const dx = b[2] - b[0],
    dz = b[3] - b[1],
    axis = dx > dz ? 0 : 1;
  const length = Math.max(dx, dz),
    span = Math.min(dx, dz);
  if (length < 1.35 || span < 0.8) return [b];
  function light(view: Observation, t: number, u: number) {
    const c = view.camera,
      x = b[0] + (axis === 0 ? t : u) - c.x,
      z = b[1] + (axis === 0 ? u : t) - c.z;
    const px = Math.floor(128 + ((Math.atan2(x, -z) - c.offset) * 128) / Math.PI);
    const py = Math.floor(64 - (Math.atan2(b[4] - c.y, Math.hypot(x, z)) * 128) / Math.PI);
    const index = (py * 256 + (((px % 256) + 256) % 256)) * 3;
    return (view.rgb[index] + 2 * view.rgb[index + 1] + view.rgb[index + 2]) / 4;
  }
  const count = Math.floor(length / 0.025);
  const rows = shots.map(view =>
    Array.from({ length: count }, (_, j) => {
      const t = (j + 0.5) * 0.025;
      if (Math.min(t, length - t) < Math.max(0.52, 0.28 * length)) return 0;
      let score = 0;
      for (let k = 0; k < 20; k++) {
        const u = (0.08 + (0.84 * (k + 0.5)) / 20) * span;
        const a = light(view, t - 0.15, u),
          m = light(view, t, u),
          c = light(view, t + 0.15, u);
        score += Math.min(100, Math.max(0, Math.min(a, c) - m - 10));
      }
      return score / 20;
    }),
  );
  let rank = 0,
    cut = 0;
  for (let j = 0; j < count; j++) {
    const evidence = rows.map(row => Math.max(...row.slice(Math.max(0, j - 7), j + 8))).sort((a, b) => b - a);
    const direct = Math.max(...rows.map(row => row[j]));
    if (direct < 32 || evidence[1] < 2.4) continue;
    const q = direct + 0.5 * evidence[1];
    if (q > rank) {
      rank = q;
      cut = (j + 0.5) * 0.025;
    }
  }
  if (!cut) return [b];
  const left: Block = [...b],
    right: Block = [...b];
  left[axis + 2] = b[axis] + cut - 0.035;
  right[axis] = b[axis] + cut + 0.035;
  return [left, right];
}
