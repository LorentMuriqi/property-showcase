import { picture } from "./media";
import { clamp, type XY } from "./geometry";
// Suggest four axis-aligned walls from sustained dark strokes near a camera.
// This is only a draft. No inferred boundary is saved until explicitly accepted.
export async function suggest(
  url: string,
  pin: { x: number; y: number },
  signal: AbortSignal,
): Promise<XY[]> {
  const canvas = await picture(url, 980, signal, false),
    w = canvas.width,
    h = canvas.height;
  const pixels = canvas.getContext("2d")!.getImageData(0, 0, w, h).data;
  const dark = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const k = (y * w + x) * 4;
    return pixels[k + 3] > 160 && pixels[k] * 0.299 + pixels[k + 1] * 0.587 + pixels[k + 2] * 0.114 < 133;
  };
  const originX = Math.round((pin.x * w) / 100),
    originY = Math.round((pin.y * h) / 100);
  function wall(vertical: boolean, step: number) {
    const along = vertical ? h : w,
      across = vertical ? w : h,
      rad = clamp(Math.round(along * 0.09), 16, 128);
    const ox = vertical ? originX : originY,
      oy = vertical ? originY : originX;
    const score = (d: number) => {
      let hit = 0;
      for (let j = -rad; j <= rad; j++) {
        for (let k = -1; k <= 1; k++) {
          if (vertical ? dark(d + k, oy + j) : dark(oy + j, d + k)) {
            hit++;
            break;
          }
        }
      }
      return hit / (2 * rad + 1);
    };
    for (let d = ox + step * Math.max(4, Math.round(across * 0.012)); d > 0 && d < across; d += step) {
      if (score(d) < 0.38) continue;
      let edge = d;
      while (edge > 0 && edge < across && Math.abs(edge - d) < across * 0.04 && score(edge + step) > 0.32)
        edge += step;
      return Math.round(((d + edge) * 5000) / across) / 100;
    }
    throw Error("Nuk dallohen katër mure. Zgjidh dy qoshet me dorë.");
  }
  const a = wall(true, -1),
    b = wall(true, 1),
    c = wall(false, -1),
    d = wall(false, 1);
  return [
    [a, c],
    [b, c],
    [b, d],
    [a, d],
  ];
}
