import type { Skin } from "./unwrap";
import { type Camera, TAU, clamp } from "./geometry";
import type { Volume } from "./volume";

// Project all occupied vertical intervals into the panorama. The first
// interval along each ray owns that texel, even underneath an overhang.
export function shadeColumn(
  vol: Volume,
  c: Camera,
  sn: number,
  nc: number,
  rmax: number,
  h: number,
  start: number,
  depth: Float32Array,
  owners: Uint8Array,
) {
  const { w, ny, dy, dx, dz, h: nz, field, x0, z0 } = vol;
  const limit = Math.min(rmax, Math.hypot(w * dx, nz * dz)),
    stride = w * nz;
  let prev = -1;
  for (let r = 0.16; r < limit; r += Math.min(dx, dz) * 0.49) {
    const x = Math.round((c.x + sn * r - x0) / dx),
      z = Math.round((c.z + nc * r - z0) / dz);
    if (x < 0 || x >= w || z < 0 || z >= nz) break;
    const k = z * w + x;
    if (prev === k) continue;
    prev = k;
    for (let y = 1; y < ny - 1; y++) {
      if (field[k + y * stride] <= 0) continue;
      const lo = (y - 1) * dy - c.y;
      while (y + 1 < ny && field[k + (y + 1) * stride] > 0) y++;
      const hi = y * dy - c.y;
      const a = Math.max(0, Math.floor((0.5 - Math.atan2(hi, r) / Math.PI) * h)),
        b = Math.min(h - 1, Math.ceil((0.5 - Math.atan2(lo, r) / Math.PI) * h));
      for (let j = start + a; j <= start + b; j++)
        if (r < depth[j]) {
          depth[j] = r;
          owners[j] = 1;
        }
    }
  }
}
export function paint(
  s: Skin,
  c: Camera,
  rgba: Uint8ClampedArray,
  score: Float32Array,
  width: number,
  source: Uint8ClampedArray,
  horizon: number,
  visibility: Float32Array,
  range: Float32Array,
) {
  const { pos, normal, id } = s.samples;
  const half = horizon / 2,
    W = Math.round(Math.sqrt(2 * range.length));
  for (let q = 0; q < s.count; q++) {
    const i = id[q],
      k = q * 3,
      x = pos[k] - c.x,
      y = pos[k + 1] - c.y,
      z = pos[k + 2] - c.z;
    const r2 = x * x + z * z,
      r = Math.sqrt(r2),
      len = Math.sqrt(r2 + y * y);
    const front = -(normal[k] * x + normal[k + 1] * y + normal[k + 2] * z) / len;
    if (front < 0.01 || len > 6.6 || r < 0.06) continue;
    const a = Math.atan2(x, -z) / TAU + 0.5,
      t = 0.5 - Math.atan2(y, r) / Math.PI;
    const vis =
      visibility[(Math.floor(a * horizon) % horizon) * half + Math.min(half - 1, Math.floor(t * half))];
    const gap = r - vis;
    if (gap > 0.19 + 0.015 * r) continue;
    const u0 = a - c.offset / TAU,
      u = u0 - Math.floor(u0);
    const d = range[Math.floor(u * W) + W * Math.min(W / 2 - 1, Math.floor((t * W) / 2))];
    const err = d ? len - d : 0;
    if (err > 0.19 + len * 0.14 || err < -0.35 - len * 0.19) continue;
    const quality =
      (front * front + 0.006) /
      ((0.22 + len * len) *
        (1 + (err / (0.093 + 0.057 * r)) ** 2) *
        (1 + (Math.max(0, gap - 0.058) / 0.076) ** 2));
    const weight = quality * quality;
    if (weight < score[i] * 0.03) continue;
    const px = u * width - 0.5,
      py = clamp((t * width) / 2 - 0.5, 0, width / 2 - 1.001);
    const sx = Math.floor(px),
      sy = Math.floor(py),
      fx = px - sx,
      fy = py - sy;
    const n = 4 * (sy * width + ((sx + width) % width)),
      m = 4 * (sy * width + ((sx + 1) % width)),
      stride = width * 4;
    let base = score[i];
    if (base > 0) {
      const diff =
        Math.abs(source[n] - rgba[4 * i]) +
        Math.abs(source[n + 1] - rgba[4 * i + 1]) +
        Math.abs(source[n + 2] - rgba[4 * i + 2]);
      if (diff > 69) {
        if (weight < base) continue;
        base = 0;
      }
    }
    for (let l = 0; l < 3; l++) {
      const col =
        (source[n + l] * (1 - fx) + source[m + l] * fx) * (1 - fy) +
        (source[n + l + stride] * (1 - fx) + source[m + l + stride] * fx) * fy;
      rgba[4 * i + l] = (rgba[4 * i + l] * base + col * weight) / (weight + base);
    }
    score[i] = weight + base;
  }
}

// Complete low-confidence and unseen sides along mesh edges. Propagation
// cannot cross a gap between two objects or import an unrelated floor texel.
export function complete(s: Skin, rgba: Uint8ClampedArray, score: Float32Array, size: number, vol?: Volume) {
  const {
    mesh,
    samples: { id, owner, pos, normal },
  } = s;
  const n = mesh.xyz.length,
    adj = Array.from({ length: n }, () => [] as number[]);
  const colour = new Float32Array(n * 4);
  for (const { idx } of mesh.faces) for (let k = 0; k < 4; k++) adj[idx[k]].push(idx[(k + 1) % 4]);
  for (let i = 0; i < s.count; i++) {
    const q = id[i],
      k = 4 * owner[i],
      mass = Math.min(1, Math.sqrt(score[q] * 80));
    if (!mass) continue;
    for (let c = 0; c < 3; c++) colour[k + c] += rgba[4 * q + c] * mass;
    colour[k + 3] += mass;
  }
  for (let k = 0; k < n * 4; k += 4)
    if (colour[k + 3]) {
      for (let c = 0; c < 3; c++) colour[k + c] /= colour[k + 3];
      colour[k + 3] = 1;
    }
  const temp = colour.slice();
  for (let step = 0; step < 36; step++) {
    let done = true;
    temp.set(colour);
    for (let j = 0; j < n; j++) {
      const k = j * 4;
      if (colour[k + 3] === 1) continue;
      let a = 0,
        b = 0,
        c = 0,
        num = 0;
      for (const q of adj[j]) {
        const m = 4 * q;
        if (!temp[m + 3]) continue;
        a += temp[m];
        b += temp[m + 1];
        c += temp[m + 2];
        num++;
      }
      if (!num) {
        done = false;
        continue;
      }
      colour[k] = a / num;
      colour[k + 1] = b / num;
      colour[k + 2] = c / num;
      colour[k + 3] = 0.5;
    }
    if (done && step > 8) break;
  }
  // A broad, low-frequency consensus prevents exposure and occlusion
  // changes from cutting seams through uniformly coloured surfaces.
  for (let step = 0; step < 4; step++) {
    temp.set(colour);
    for (let j = 0; j < n; j++) {
      const k = j * 4;
      let a = 0,
        b = 0,
        c = 0,
        num = 0;
      for (const q of adj[j]) {
        const m = 4 * q;
        if (!temp[m + 3]) continue;
        const dot =
          mesh.normals[q][0] * mesh.normals[j][0] +
          mesh.normals[q][1] * mesh.normals[j][1] +
          mesh.normals[q][2] * mesh.normals[j][2];
        const diff = (temp[k] + temp[k + 1] + temp[k + 2] - temp[m] - temp[m + 1] - temp[m + 2]) / 3;
        const w = (0.16 + 0.84 * Math.max(0, dot)) / (1 + (diff / 72) ** 2);
        a += temp[m] * w;
        b += temp[m + 1] * w;
        c += temp[m + 2] * w;
        num += w;
      }
      if (!num) continue;
      colour[k] = 0.38 * temp[k] + (0.62 * a) / num;
      colour[k + 1] = 0.38 * temp[k + 1] + (0.62 * b) / num;
      colour[k + 2] = 0.38 * temp[k + 2] + (0.62 * c) / num;
    }
  }
  const diffuse = vol ? ambient(vol, s) : undefined;
  for (let q = 0; q < s.count; q++) {
    const i = id[q],
      k = 4 * owner[q],
      h = pos[3 * q + 1],
      ny = normal[3 * q + 1];
    const delta = Math.max(
      Math.abs(colour[k] - rgba[4 * i]),
      Math.abs(colour[k + 1] - rgba[4 * i + 1]),
      Math.abs(colour[k + 2] - rgba[4 * i + 2]),
    );
    const mix =
      (clamp(Math.sqrt(score[i] * 3600), 0, 1) * (0.93 + 0.06 * Math.max(0, ny))) / (1 + (delta / 93) ** 3);
    const shade =
      (0.898 + 0.166 * ny - 0.095 * normal[3 * q] - 0.039 * normal[3 * q + 2]) *
      (1 - 0.32 * Math.exp(-h * 8)) *
      (diffuse?.[q] ?? 1);
    for (let c = 0; c < 3; c++) {
      const hidden = colour[k + 3] ? colour[k + c] : [169, 150, 128][c];
      rgba[i * 4 + c] = (rgba[i * 4 + c] * mix + hidden * (1 - mix)) * shade;
    }
    score[i] = 1;
  }
  // Extend two pixels of border inside each island, then replicate the
  // edge into the atlas gutter. Never sample a neighbouring chart.
  for (const [index, p] of s.patches.entries()) {
    let r = 0,
      g = 0,
      b = 0,
      num = 0;
    for (const f of s.tiles[index].faces)
      for (const j of mesh.faces[f].idx) {
        const i = j * 4;
        if (!colour[i + 3]) continue;
        r += colour[i];
        g += colour[i + 1];
        b += colour[i + 2];
        num++;
      }
    // Even when a narrow triangle is smaller than one texel there must
    // be a valid base colour at every mip level.
    const ar = num ? r / num : 164,
      ag = num ? g / num : 148,
      ab = num ? b / num : 132;
    for (let y = -3; y < p.sh + 3; y++)
      for (let x = -3; x < p.sw + 3; x++) {
        const k = (p.py + y) * size + p.px + x;
        if (!score[k]) {
          rgba[k * 4] = ar;
          rgba[k * 4 + 1] = ag;
          rgba[k * 4 + 2] = ab;
        }
      }
    for (let pass = 1; pass <= 3; pass++) {
      for (let y = -pass; y < p.sh + pass; y++)
        for (let x = -pass; x < p.sw + pass; x++) {
          const i = (p.py + y) * size + p.px + x;
          if (score[i]) continue;
          let a = 0,
            b = 0,
            c = 0,
            n = 0;
          for (let v = -1; v <= 1; v++)
            for (let u = -1; u <= 1; u++) {
              if (
                x + u < 1 - pass ||
                x + u >= p.sw + pass - 1 ||
                y + v < 1 - pass ||
                y + v >= p.sh + pass - 1
              )
                continue;
              const j = i + u + v * size;
              if (score[j] > 0 && score[j] <= pass) {
                a += rgba[4 * j];
                b += rgba[4 * j + 1];
                c += rgba[4 * j + 2];
                n++;
              }
            }
          if (n) {
            rgba[4 * i] = a / n;
            rgba[4 * i + 1] = b / n;
            rgba[4 * i + 2] = c / n;
            score[i] = pass + 1;
          }
        }
    }
  }
}

// Estimate ambient occlusion only once per vertex during authoring.
// A cosine-weighted kernel near the surface darkens recesses and seams.
// The client receives the result as part of the existing colour map.
function ambient(vol: Volume, skin: Skin) {
  const { xyz, normals, faces } = skin.mesh;
  const { w, h, ny, dx, dy, dz, x0, z0, field } = vol;
  const neighbours = xyz.map(() => [] as number[]);
  for (const { idx } of faces) for (let i = 0; i < 4; i++) neighbours[idx[i]].push(idx[(i + 1) % 4]);
  const ao = new Float32Array(xyz.length);
  const directions = Array.from({ length: 36 }, (_, i) => {
    const y = (i + 0.5) / 18 - 1,
      r = Math.sqrt(1 - y * y);
    return [Math.sin(i * 2.399963) * r, y, Math.cos(i * 2.399963) * r];
  });
  const steps = [dy * 1.36, dy * 2.3, dy * 3.75, dy * 5.6, dy * 8];
  for (let i = 0; i < xyz.length; i++) {
    const [x, y, z] = xyz[i],
      [nx, ny0, nz] = normals[i];
    let occ = 0,
      mass = 0;
    for (const [a, b, c] of directions) {
      const dot = nx * a + ny0 * b + nz * c;
      if (dot < 0.065) continue;
      const weight = dot * (1 + 0.36 * b);
      mass += weight;
      for (const r of steps) {
        const j = Math.round((x - x0) / dx + 0.45 * nx + (a * r) / dx);
        const k = Math.round((z - z0) / dz + 0.45 * nz + (c * r) / dz);
        const m = Math.round((y + b * r) / dy + 0.45 * ny0 + 0.5);
        if (j < 0 || k < 0 || j >= w || k >= h || m >= ny) break;
        if (m <= 0 || field[j + w * (k + m * h)] > 0.04) {
          occ += weight / (1 + 8 * r * r);
          break;
        }
      }
    }
    ao[i] = occ / (mass + 0.00001);
  }
  for (let pass = 0; pass < 2; pass++) {
    const raw = ao.slice();
    for (let k = 0; k < ao.length; k++) {
      let sum = raw[k] * 1.2,
        count = 1.2;
      for (const j of neighbours[k]) {
        sum += raw[j];
        count++;
      }
      ao[k] = sum / count;
    }
  }
  const { owner, pos } = skin.samples;
  const out = new Float32Array(skin.count);
  for (let q = 0; q < skin.count; q++) {
    const k = owner[q];
    let sum = 0,
      n = 0;
    for (let j = -1; j < neighbours[k].length; j++) {
      const i = j < 0 ? k : neighbours[k][j];
      const v = xyz[i];
      const d = (v[0] - pos[q * 3]) ** 2 + (v[1] - pos[q * 3 + 1]) ** 2 + (v[2] - pos[q * 3 + 2]) ** 2;
      const w = 1 / (0.095 * dy * dy + d);
      sum += w * ao[i];
      n += w;
    }
    out[q] = 1 - 0.68 * (sum / n);
  }
  return out;
}
