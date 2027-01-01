import { H, W, type Shot } from "./field";
import { TAU, clamp, covers, wallDistance, type Space } from "./geometry";
import type { Volume } from "./volume";
function middle(a: number[]) {
  a.sort((x, y) => x - y);
  return a[a.length >> 1];
}
// Estimate wall-adjacent fronts independently of the floor prior. Assign each
// measurement to the first wall behind it. Only use views in front of a
// candidate, with enough range to observe a change of depth above it.
export function fitFronts(room: Space, vol: Volume, shots: Shot[], photos: Uint8Array[]) {
  const { w, h, ny, x0, z0, dx, dz, dy, field } = vol,
    plane = w * h;
  if (room.walls.length > 32) return;
  if (
    shots.length < 3 ||
    shots.length > 24 ||
    dy > 0.085 ||
    photos.length !== shots.length ||
    photos.some(p => p?.length !== W * H)
  )
    return;
  // Extra front geometry must never push a previously usable mesh over
  // the decoding budget. Count signed crossings before reserving any cells.
  let faces = 0;
  for (let m = 0; m < ny - 1; m++)
    for (let j = 0; j < h - 1; j++)
      for (let i = 0; i < w - 1; i++) {
        const k = i + j * w + m * plane,
          side = field[k] > 0;
        if (side !== field[k + 1] > 0) faces++;
        if (side !== field[k + w] > 0) faces++;
        if (m > 0 && side !== field[k + plane] > 0) faces++;
      }
  if (faces > 22400) return;
  const bands = 13,
    bandH = 0.14,
    start = 0.22;
  const rays = shots.map(({ c }) =>
    Array.from({ length: W }, (_, k) => {
      const a = ((k + 0.5) / W - 0.5) * TAU + c.offset;
      return { x: Math.sin(a), z: -Math.cos(a), wall: wallDistance(room.walls, c, a) };
    }),
  );
  type Fit = { d: number; y: number; count: number };
  let extra = 0;
  for (const [q, [ax, az]] of room.walls.entries()) {
    const [bx, bz] = room.walls[(q + 1) % room.walls.length];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 0.85 || len > 18) continue;
    const tx = (bx - ax) / len,
      tz = (bz - az) / len,
      nx = -tz,
      nz = tx;
    const column = (x: number, z: number) => (x - ax) * tx + (z - az) * tz;
    const depth = (x: number, z: number) => (x - ax) * nx + (z - az) * nz;
    const n = Math.ceil(len / 0.105),
      step = len / n;
    const maps = shots.map(({ c, depth: range }, i) => {
      const grid = Array.from({ length: n * bands }, () => [] as number[]);
      const distance = depth(c.x, c.z);
      if (distance < 0.68 || distance > 5.4) return grid;
      for (let k = 0; k < W; k++) {
        const ray = rays[i][k],
          cosine = -nx * ray.x - nz * ray.z;
        if (cosine < 0.4 || Math.abs(ray.wall * cosine - distance) > 0.07) continue;
        for (let j = H / 2 - 40; j < H / 2 + 61; j++) {
          const a = (0.5 - (j + 0.5) / H) * Math.PI,
            d = range[j * W + k];
          if (!d || d > 5.25) continue;
          const y = c.y + d * Math.sin(a),
            r = d * Math.cos(a),
            gap = distance - r * cosine;
          if (gap < -0.64 || gap > 1.37 || r < 0.43) continue;
          const b = Math.round((y - start) / bandH);
          if (b < 0 || b >= bands) continue;
          const u = Math.floor(column(c.x + r * ray.x, c.z + r * ray.z) / step);
          if (u < 0 || u >= n) continue;
          for (let t = Math.max(0, u - 1); t <= Math.min(n - 1, u + 1); t++) grid[t * bands + b].push(gap);
        }
      }
      return grid;
    });
    // A front must be stable over multiple vertical bands, stand clear
    // of the wall above and have support from two separate photographs.
    const raw: (Fit | undefined)[] = Array(n);
    for (let u = 2; u < n - 2; u++) {
      const votes: Fit[] = [];
      for (const grid of maps) {
        const vals = (j: number) => grid[u * bands + j];
        const band = Array.from({ length: bands }, (_, j) => (vals(j).length >= 3 ? middle(vals(j)) : NaN));
        const front = band.slice(1, 5).filter(Number.isFinite),
          back = band.slice(10).filter(Number.isFinite);
        if (front.length < 3 || back.length < 2) continue;
        const d = middle(front),
          rear = middle(back);
        if (d < 0.26 || d > 0.94 || d - rear < 0.145 || front[front.length - 1] - front[0] > 0.21) continue;
        let j = 4;
        while (j < 11 && band[j] >= d - Math.min(0.137, (d - rear) * 0.54)) j++;
        if (j >= 10) continue;
        votes.push({ d, y: start + (j - 0.5) * bandH, count: 1 });
      }
      if (votes.length < 2) continue;
      const accepted = votes
        .map(a => votes.filter(b => Math.abs(a.d - b.d) < 0.145 && Math.abs(a.y - b.y) < 0.29))
        .sort((a, b) => b.length - a.length)[0];
      if (accepted.length < 2) continue;
      const d = middle(accepted.map(t => t.d)),
        y = middle(accepted.map(t => t.y));
      raw[u] = { d, y, count: accepted.length };
    }
    for (let i = 1; i < n - 1; i++) {
      const l = raw[i - 1],
        r = raw[i + 1];
      if (
        l &&
        r &&
        (!raw[i] || Math.abs(raw[i]!.y - l.y) > 0.295) &&
        Math.abs(l.d - r.d) < 0.12 &&
        Math.abs(l.y - r.y) < 0.21
      )
        raw[i] = { d: (l.d + r.d) / 2, y: (l.y + r.y) / 2, count: 0 };
    }
    for (let k = 0; k < n;) {
      if (!raw[k]) {
        k++;
        continue;
      }
      const startK = k;
      while (
        k < n &&
        raw[k] &&
        Math.abs(raw[k]!.d - raw[startK]!.d) < 0.235 &&
        Math.abs(raw[k]!.y - raw[startK]!.y) < 0.215
      )
        k++;
      const pts = raw.slice(startK, k) as Fit[];
      let left = startK * step,
        right = k * step;
      if (right - left < 0.54 || pts.filter(p => p.count > 0).length < 5) continue;
      const deep = middle(pts.map(p => p.d));
      let high = middle(pts.map(p => p.y));
      // Refine the silhouette on the original viewing rays. A contrast
      // edge must have the same sign from at least two viewpoints.
      const evidence = (t: number, vertical: boolean) => {
        const patches = shots.map(({ c }, j) => {
          if (depth(c.x, c.z) < deep + 0.35) return 0;
          let sum = 0,
            mass = 0;
          for (let i = 0; i <= 13; i++) {
            const u = vertical ? t : left + (0.12 + (0.76 * i) / 13) * (right - left);
            const y = vertical ? (0.2 + (0.63 * i) / 13) * high : t;
            const x = ax + u * tx + deep * nx,
              z = az + u * tz + deep * nz;
            const r = Math.hypot(x - c.x, z - c.z);
            const incidence = (depth(c.x, c.z) - deep) / r;
            if (incidence < 0.43 || r > 5) continue;
            const get = (a: number) => {
              const vx = x - c.x + (vertical ? tx * a : 0),
                vz = z - c.z + (vertical ? tz * a : 0),
                vy = y - c.y + (vertical ? 0 : a);
              const U = (1.5 + (Math.atan2(vx, -vz) - c.offset) / TAU) * W - 0.5,
                V = (0.5 - Math.atan2(vy, Math.hypot(vx, vz)) / Math.PI) * H - 0.5;
              const i = Math.floor(U),
                j0 = Math.floor(V);
              if (j0 < 0 || j0 + 1 >= H) return 0;
              const row = (y: number) =>
                (1 - U + i) * photos[j][((i + W) % W) + y * W] +
                (U - i) * photos[j][((i + 1 + W) % W) + y * W];
              return (1 - V + j0) * row(j0) + (V - j0) * row(j0 + 1);
            };
            const radius = Math.min(0.09, 0.026 + 0.018 * r);
            sum += clamp(get(radius) - get(-radius), -80, 80);
            mass++;
          }
          return mass > 9 ? sum / mass : 0;
        });
        const rank = (s: number) => {
          const m = patches.map(v => s * v).sort((a, b) => b - a);
          return Math.min(m[0], m[1] * 1.5) + Math.max(0, m[1]);
        };
        return Math.max(rank(1), rank(-1));
      };
      const edgeScores: number[] = [];
      function snap(origin: number, vertical: boolean, radius: number) {
        let score = 0,
          coord = origin;
        for (let i = -12; i <= 12; i++) {
          const t = origin + (i * radius) / 12;
          const w = evidence(t, vertical) / (1 + 0.55 * (i / 12) ** 2);
          if (w > score) {
            score = w;
            coord = t;
          }
        }
        edgeScores.push(score);
        return score > 20 ? coord : origin;
      }
      left = snap(left, true, 0.24);
      right = snap(right, true, 0.24);
      high = snap(high, false, 0.235);
      if (
        right - left < 0.48 ||
        left < 0.12 ||
        right > len - 0.12 ||
        high > (ny - 2) * dy ||
        edgeScores[2] < 24 ||
        Math.max(edgeScores[0], edgeScores[1]) < 24
      )
        continue;

      const cells: { id: number; u: number; gap: number }[] = [];
      let collision = 0;
      for (let j = 1; j < h - 1; j++)
        for (let i = 1; i < w - 1; i++) {
          const x = x0 + dx * i,
            z = z0 + dz * j,
            gap = depth(x, z),
            u = column(x, z);
          if (gap < 0.01 || gap > deep + 0.095 || u < left - 0.12 || u > right + 0.12) continue;
          const id = i + j * w;
          if (!covers(room.walls, x, z)) {
            collision++;
            continue;
          }
          for (let l = 1; l < ny - 1; l++)
            if (field[id + l * plane] > 0.0) {
              collision++;
              break;
            }
          cells.push({ id, u, gap });
        }
      if (
        cells.length < 25 ||
        shots.some(({ c }) => {
          const u = column(c.x, c.z);
          return u > left - 0.28 && u < right + 0.28 && depth(c.x, c.z) >= 0 && depth(c.x, c.z) < deep + 0.32;
        })
      )
        continue;
      const cost = (2 * ((right - left + deep) * high + (right - left) * deep)) / dy ** 2;
      if (extra + cost > Math.min(3250, (23700 - faces) * 0.65) || collision > 0) continue;
      (vol.returns ??= []).push({ wall: q, left, right, deep });
      extra += cost;
      for (const { id, u, gap } of cells) {
        for (let m = 1; m < ny - 1; m++) {
          const height = (m - 0.5) * dy;
          const sdf = Math.min(gap - 0.026, deep - gap, u - left, right - u, high - height);
          const at = id + m * plane;
          field[at] = Math.max(field[at], clamp(sdf / dy, -1, 1));
        }
      }
    }
  }
}
