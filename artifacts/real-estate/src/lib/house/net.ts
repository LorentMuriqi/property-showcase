import { bounds, chart } from "./atlas";
import { type Space } from "./geometry";
export type Point = [number, number, number];
export type Face = { idx: number[]; axis: number; sign: number };
export type Surface = { xyz: Point[]; faces: Face[]; normals: Point[]; codes: number[] };
type Tile = { faces: number[]; u: number; v: number; x: number; y: number; w: number; h: number };

// Label the connected sheets visible along each of the six grid directions.
// Faces on opposite sides of a surface always occupy distinct UV charts.
function split({ faces, xyz }: Surface) {
  const incident = xyz.map(() => [] as number[]);
  for (const [i, f] of faces.entries()) for (const k of f.idx) incident[k].push(i);
  const seen = new Uint8Array(faces.length);
  const tiles: Tile[] = [];
  for (const [i, f] of faces.entries()) {
    if (seen[i]) continue;
    const list = [i],
      u = (f.axis + 1) % 3,
      v = (f.axis + 2) % 3;
    let x = Infinity,
      y = Infinity,
      r = -Infinity,
      b = -Infinity;
    seen[i] = 1;
    for (let j = 0; j < list.length; j++) {
      const face = faces[list[j]];
      for (const k of face.idx) {
        const p = xyz[k];
        x = Math.min(x, p[u]);
        r = Math.max(r, p[u]);
        y = Math.min(y, p[v]);
        b = Math.max(b, p[v]);
        for (const q of incident[k])
          if (!seen[q] && faces[q].axis === f.axis && faces[q].sign === f.sign) {
            seen[q] = 1;
            list.push(q);
          }
      }
    }
    tiles.push({ faces: list, u, v, x, y, w: Math.max(0.016, r - x), h: Math.max(0.016, b - y) });
  }
  return tiles;
}

export function layout(room: Space, mesh: Surface, size: number) {
  const tiles = split(mesh);
  if (tiles.length > 4000) throw Error("Modeli ka shumë detaje të izoluara.");
  // Fixed metric rounding makes packing and chart order reproducible.
  for (const t of tiles) {
    t.w = Math.ceil(t.w * 1000 - 0.000001) / 1000;
    t.h = Math.ceil(t.h * 1000 - 0.000001) / 1000;
  }
  const all = chart(room, [], size, tiles);
  const planes = all.slice(0, 1 + room.walls.length);
  const patches = all.slice(planes.length);
  return { tiles, planes, patches };
}

// A crossing cell carries an edge mask, winding and three sub-voxel
// offsets. Predict the next occupied cell in scan order. Connectivity
// and texture coordinates then need no separate arrays on the wire.
export function encode(
  surface: Surface,
  vol: { w: number; h: number; ny: number; dx: number; dz: number; dy: number; x0: number; z0: number },
) {
  const { w, h, ny, dx, dz, dy, x0, z0 } = vol;
  const step = Math.round(dy * 100000);
  const out = [1, w, h, ny, step & 255, step >> 8, surface.xyz.length & 255, surface.xyz.length >> 8];
  let last = -1;
  const q = (n: number) => Math.min(63, Math.max(0, Math.round(30 * (n + 0.55))));
  for (const [i, p] of surface.xyz.entries()) {
    const id = surface.codes[2 * i],
      bits = surface.codes[2 * i + 1];
    let gap = id - last - 1;
    last = id;
    while (gap >= 128) {
      out.push((gap & 127) | 128);
      gap >>= 7;
    }
    out.push(gap);
    const x = id % w,
      y = Math.floor(id / w) % ny,
      z = Math.floor(id / (w * ny));
    const data =
      bits |
      (q((p[0] - x0) / dx - x) << 4) |
      (q(p[1] / dy + 0.5 - y) << 10) |
      (q((p[2] - z0) / dz - z) << 16);
    out.push(data & 255, (data >> 8) & 255, data >> 16);
  }
  let binary = "";
  for (let i = 0; i < out.length; i += 16384) binary += String.fromCharCode(...out.slice(i, i + 16384));
  return btoa(binary);
}
function valid(b: boolean): asserts b {
  if (!b) throw Error("Të dhënat e rrjetës 3D janë të pavlefshme.");
}
export function decode(room: Space, encoded: string): Surface {
  valid(encoded.length <= 270000);
  const raw = atob(encoded),
    read = (i: number) => raw.charCodeAt(i);
  const w = read(1),
    h = read(2),
    ny = read(3),
    dy = (read(4) + 256 * read(5)) / 100000,
    n = read(6) + 256 * read(7);
  valid(
    read(0) === 1 &&
      w >= 3 &&
      w <= 240 &&
      h >= 3 &&
      h <= 240 &&
      ny >= 3 &&
      ny <= 32 &&
      dy >= 0.04 &&
      dy <= 0.5 &&
      dy * (ny - 1) < room.height + 0.25 &&
      n >= 8 &&
      n <= 32000 &&
      raw.length >= 8 + 4 * n,
  );
  const { left, top, right, bottom } = bounds(room),
    dx = (right - left) / (w - 1),
    dz = (bottom - top) / (h - 1);
  const strides = [1, w, w * ny],
    cells = new Uint16Array(w * h * ny);
  const xyz: Point[] = [],
    faces: Face[] = [];
  let pos = 8,
    id = -1;
  const sub = (n: number) => (n & 63) / 30 - 0.55;
  for (let i = 0; i < n; i++) {
    let gap = 0,
      shift = 0,
      value;
    do {
      valid(shift <= 21 && pos < raw.length);
      value = read(pos++);
      gap |= (value & 127) << shift;
      shift += 7;
    } while (value & 128);
    id += gap + 1;
    valid(id < cells.length && pos + 3 <= raw.length);
    const code = read(pos++) + 256 * read(pos++) + 65536 * read(pos++);
    const x = id % w,
      y = Math.floor(id / w) % ny,
      z = Math.floor(id / (w * ny));
    valid(x < w - 1 && y < ny - 1 && z < h - 1 && code < 4194304);
    const X = x + sub(code >> 4),
      Y = y - 0.5 + sub(code >> 10),
      Z = z + sub(code >> 16);
    valid(X >= 0 && X <= w - 1 && Z >= 0 && Z <= h - 1 && Y * dy <= room.height);
    xyz.push([left + dx * X, Math.max(0.002, Y * dy), top + dz * Z]);
    cells[id] = i + 1;
    for (let axis = 0; axis < 3; axis++)
      if (code & (1 << axis)) {
        const u = strides[(axis + 1) % 3],
          v = strides[(axis + 2) % 3];
        valid((axis === 0 || x > 0) && (axis === 1 || y > 0) && (axis === 2 || z > 0));
        const idx = [i, cells[id - u] - 1, cells[id - u - v] - 1, cells[id - v] - 1];
        valid(idx[1] >= 0 && idx[2] >= 0 && idx[3] >= 0);
        const sign = code & 8 ? -1 : 1;
        if (sign < 0) idx.reverse();
        faces.push({ idx, axis, sign });
        valid(faces.length <= 24500);
      }
  }
  valid(pos === raw.length && faces.length >= 24);
  return { xyz, faces, codes: [], normals: [] };
}
