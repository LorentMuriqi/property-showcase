import { roomDepth, TAU, type Camera, type Depth, type Space } from "./geometry";
import type { Frame } from "./vision";

// Small colour previews live only in the construction worker. No image or
// appearance data is added to the database or sent to a third party.
export function thumbnail(frame: Frame) {
  const rgb = new Uint8Array(256 * 128 * 3),
    w = frame.width;
  for (let y = 0; y < 128; y++)
    for (let x = 0; x < 256; x++) {
      const row = Math.min(w / 2 - 2, Math.max(1, Math.floor(((y + 0.5) * w) / 256)));
      const col = Math.min(w - 2, Math.max(1, Math.floor(((x + 0.5) * w) / 256)));
      const i = 4 * (row * w + col);
      for (let c = 0; c < 3; c++)
        rgb[(y * 256 + x) * 3 + c] = Math.round(
          (2 * frame.pixels[i + c] +
            frame.pixels[i - 4 + c] +
            frame.pixels[i + 4 + c] +
            frame.pixels[i - 4 * w + c] +
            frame.pixels[i + 4 * w + c]) /
            6,
        );
    }
  return rgb;
}
export type Observation = { camera: Camera; depth: Depth; rgb: Uint8Array };

// Sweep along a ray using registered cameras of the same room. A surface
// that another camera would see in free space contradicts its depth. If it
// is behind another object it cannot cast a reliable colour vote.
export function fuse(shape: Space, map: Depth, rgb: Uint8Array, peers: Observation[]) {
  if (!peers.length || map.width !== 256) return;
  const shell = roomDepth(shape, 256).meters,
    c = shape.camera;
  const prior = map.meters.slice();
  const gain = Math.min(1, peers.length * 0.42);
  for (let y = 38; y < 106; y++) {
    const p = (0.5 - (y + 0.5) / 128) * Math.PI,
      cos = Math.cos(p),
      sy = Math.sin(p);
    for (let x = 0; x < 256; x++) {
      const i = y * 256 + x,
        z0 = prior[i],
        limit = shell[i];
      if (z0 <= 0.35 || !limit) continue;
      const raised = z0 < limit - 0.1;
      if (!raised) {
        if (peers.length < 2) continue;
        let near = 0;
        for (let j = -2; j <= 2; j++)
          for (let k = -2; k <= 2; k++) {
            const n = (y + j) * 256 + ((x + k + 256) % 256);
            if (prior[n] < shell[n] - 0.15) near++;
          }
        if (near < 5) continue;
      }
      const angle = ((x + 0.5) / 256 - 0.5) * TAU + c.offset;
      const sx = cos * Math.sin(angle),
        sz = -cos * Math.cos(angle);
      const r = rgb[i * 3],
        g = rgb[i * 3 + 1],
        b = rgb[i * 3 + 2];
      let best = -Infinity,
        pick = z0;
      const steps = 31;
      const lo = Math.max(0.36, z0 * (raised ? 0.46 : 0.47)),
        hi = Math.min(limit, z0 * 1.55);
      for (let k = -1; k <= steps; k++) {
        const d = k === -1 ? z0 : lo + ((hi - lo) * k) / steps;
        const h = d * sy;
        if (c.y + h > shape.height - 0.25) continue;
        const wx = c.x + sx * d,
          wz = c.z + sz * d;
        let total = 0,
          votes = 0;
        for (const q of peers) {
          const dx = wx - q.camera.x,
            dz = wz - q.camera.z;
          const plane = dx * dx + dz * dz,
            expected = Math.sqrt(plane + h * h);
          if (expected < 0.36) continue;
          const u = (0.5 + (Math.atan2(dx, -dz) - q.camera.offset) / TAU) * 256 - 0.5;
          const v = (0.5 - Math.atan2(h, Math.sqrt(plane)) / Math.PI) * 128 - 0.5;
          const col = (Math.round(u) + 512) % 256,
            row = Math.round(v);
          if (row < 1 || row > 126) continue;
          const n = row * 256 + col;
          const dist = q.depth.meters[n];
          if (!dist) continue;
          const diff = (dist - expected) / (0.085 + 0.072 * expected);
          if (diff < -3.6) continue;
          const color = (t: number) => {
            const dr = q.rgb[t * 3] - r,
              dg = q.rgb[t * 3 + 1] - g,
              db = q.rgb[t * 3 + 2] - b;
            return dr * dr + dg * dg + db * db;
          };
          const error = color(n);
          const err =
            error < 400
              ? error
              : Math.min(
                  error,
                  160 +
                    Math.min(
                      color(n - 256),
                      color(n + 256),
                      color(n + (col === 255 ? -255 : 1)),
                      color(n + (col === 0 ? 255 : -1)),
                    ),
                );
          const match = 1 / (1 + err / 800);
          const close = 1 / (1 + diff * diff);
          const visible = diff < 0 ? 1 / (1 + 0.13 * diff * diff) : 1;
          total +=
            visible * (match * 1.4 - 0.42 + close * (0.07 + match * 0.55)) -
            Math.min(0.55, Math.max(0, diff - 0.6) * 0.35) * (1 - match);
          if (match > 0.6 && (diff > 0 || close > 0.2)) votes++;
        }
        const delta = (d - z0) / (0.065 + 0.13 * z0);
        const rank = total + 0.57 / (1 + delta * delta);
        if (rank > best && (k === -1 || votes >= (raised ? 1 : 2) || d >= limit - 0.06)) {
          best = rank;
          pick = d;
        }
      }
      const z = z0 + (pick - z0) * gain;
      const h = c.y + z * sy;
      map.meters[i] = z < limit - 0.12 && h > 0.09 && h < shape.height - 0.27 ? z : limit;
    }
  }
}
