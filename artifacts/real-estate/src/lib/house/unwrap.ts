import { type Space } from "./geometry";

import { layout, type Surface } from "./net";
export type Skin = ReturnType<typeof unwrap>;
type Sample = { id: Uint32Array; pos: Float32Array; normal: Float32Array; owner: Uint32Array };
export function unwrap(room: Space, mesh: Surface, size: number) {
  const { tiles, planes, patches } = layout(room, mesh, size);
  const n = patches.reduce((sum, p) => sum + p.sw * p.sh, 0);
  const samples: Sample = {
    id: new Uint32Array(n),
    pos: new Float32Array(n * 3),
    normal: new Float32Array(n * 3),
    owner: new Uint32Array(n),
  };

  let count = 0;

  for (const [i, t] of tiles.entries()) {
    const p = patches[i],
      w = p.sw,
      h = p.sh;
    const mask = new Int32Array(w * h).fill(-1);
    const distance = new Float32Array(w * h).fill(-100);

    const X = (k: number) => ((mesh.xyz[k][t.u] - t.x) * w) / t.w;
    const Y = (k: number) => ((mesh.xyz[k][t.v] - t.y) * h) / t.h;
    function triangle(a: number, b: number, c: number) {
      const x = X(a),
        y = Y(a),
        bx = X(b) - x,
        by = Y(b) - y,
        cx = X(c) - x,
        cy = Y(c) - y;
      const det = bx * cy - by * cx;
      if (Math.abs(det) < 0.000001) return;
      const loX = Math.max(0, Math.floor(x + Math.min(0, bx, cx) - 0.55)),
        hiX = Math.min(w - 1, Math.ceil(x + Math.max(0, bx, cx)));
      const loY = Math.max(0, Math.floor(y + Math.min(0, by, cy) - 0.55)),
        hiY = Math.min(h - 1, Math.ceil(y + Math.max(0, by, cy)));
      for (let j = loY; j <= hiY; j++)
        for (let k = loX; k <= hiX; k++) {
          const dx = k + 0.5 - x,
            dy = j + 0.5 - y,
            mu = (dx * cy - dy * cx) / det,
            mv = (bx * dy - by * dx) / det,
            ma = 1 - mu - mv;
          const q = j * w + k;
          const margin = Math.min(mu, mv, ma);
          if (margin < -0.39 || margin <= distance[q]) continue;
          distance[q] = margin;
          if (mask[q] < 0) mask[q] = count++;
          const ref = mask[q];
          samples.id[ref] = (p.py + j) * size + p.px + k;
          samples.owner[ref] = ma >= mu && ma >= mv ? a : mu >= mv ? b : c;
          const fa = Math.max(0, ma),
            fb = Math.max(0, mu),
            fc = Math.max(0, mv),
            sum = fa + fb + fc;
          for (let l = 0; l < 3; l++) {
            samples.pos[ref * 3 + l] =
              (fa * mesh.xyz[a][l] + fb * mesh.xyz[b][l] + fc * mesh.xyz[c][l]) / sum;
            samples.normal[ref * 3 + l] =
              (fa * mesh.normals[a][l] + fb * mesh.normals[b][l] + fc * mesh.normals[c][l]) / sum;
          }
        }
    }
    for (const q of t.faces) {
      const [a, b, c, d] = mesh.faces[q].idx;
      const dist = (i: number, j: number) =>
        mesh.xyz[i].reduce((s, x, l) => s + (x - mesh.xyz[j][l]) ** 2, 0);
      if (dist(a, c) <= dist(b, d)) {
        triangle(a, b, c);
        triangle(a, c, d);
      } else {
        triangle(a, b, d);
        triangle(b, c, d);
      }
    }
  }
  if (!count) throw Error("Rrjeta tejkalon kufirin e modelit.");
  return { planes, patches, samples, count, mesh, tiles };
}
