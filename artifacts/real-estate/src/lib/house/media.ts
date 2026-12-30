import type { MapScene } from "../auraPlan";
import { resolveAuraPanorama } from "../auraTileAssets";
import { clamp, type Depth } from "./geometry";

// Stop oversized responses before retaining and decoding the entire object.
export async function asset(url: string, signal: AbortSignal, max: number, refresh = false) {
  const ctl = new AbortController(),
    stop = () => ctl.abort();
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  const timer = window.setTimeout(stop, 12000);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      cache: refresh ? "reload" : "default",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      mode: "cors",
    });
    if (!r.ok || !r.body) throw Error("Skedari nuk u hap. Kontrollo linkun dhe CORS në R2.");
    if (Number(r.headers.get("content-length")) > max) throw Error("Skedari është shumë i madh.");
    const data = await bounded(r.body, max);
    return new Blob([data], { type: r.headers.get("Content-Type")?.split(";")[0] || "" });
  } finally {
    ctl.abort();
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}
async function bounded(stream: ReadableStream<Uint8Array>, max: number) {
  const reader = stream.getReader(),
    parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.length;
      if (total > max) throw Error("Madhësia e skedarit tejkalon kufirin.");
      parts.push(r.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const data = new Uint8Array(total);
  let start = 0;
  for (const part of parts) {
    data.set(part, start);
    start += part.length;
  }
  return data;
}
function check(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Anuluar", "AbortError");
}

export async function picture(
  url: string,
  width: number,
  signal: AbortSignal,
  panorama = true,
  refresh = false,
) {
  const image = await asset(url, signal, panorama ? 20 * 1024 * 1024 : 6 * 1024 * 1024, refresh);
  check(signal);
  const canvas = document.createElement("canvas");
  let source: ImageBitmap | HTMLImageElement;
  if (typeof createImageBitmap === "function" && image.type !== "image/svg+xml") {
    source = await createImageBitmap(image, { resizeWidth: width, resizeQuality: "medium" });
  } else {
    const src = URL.createObjectURL(image),
      img = new Image();
    try {
      img.src = src;
      await img.decode();
      source = img;
    } finally {
      URL.revokeObjectURL(src);
    }
  }
  try {
    check(signal);
    const ratio = source.width / source.height;
    if (!Number.isFinite(ratio) || ratio < 0.25 || ratio > 8 || (panorama && Math.abs(ratio - 2) > 0.055))
      throw Error("Përdor panoramë të plotë 360° me raport 2:1.");
    canvas.width = width;
    canvas.height = panorama ? width / 2 : Math.round(width / ratio);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw Error("Nuk u hap figura.");
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    if ("close" in source) source.close();
  }
}
export async function panorama(
  scene: MapScene,
  width: number,
  signal: AbortSignal,
  thumbnailFirst = false,
  refresh = false,
) {
  const src = scene.imageUrl;
  const thumb = scene.thumbnailUrl;

  if (!src) throw Error("Mungon panorama.");
  let base: string | undefined;
  try {
    const meta = await resolveAuraPanorama(src);
    check(signal);
    base = meta.panorama.baseUrl ?? undefined;
    if (thumbnailFirst && !meta.tiled && thumb && thumb !== base) {
      try {
        return await picture(thumb, width, signal, true, refresh);
      } catch {
        check(signal);
      }
    }
    if (base) return await picture(base, width, signal, true, refresh);
  } catch {
    check(signal);
  }
  if (thumb && thumb !== base) return picture(thumb, width, signal, true, refresh);
  throw Error("Panorama nuk u hap. Kontrollo preview.webp, formatin 2:1 dhe CORS.");
}

// Non-interlaced grayscale 16-bit PNG. Each sample is a radial distance in
// millimetres. Keep the original integer samples, bypassing browser colour
// management and the 8-bit precision of a normal image canvas.
const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const table = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let j = 0; j < 8; j++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
  return i >>> 0;
});
function crc(bytes: Uint8Array) {
  let n = -1;
  for (const b of bytes) n = table[(n ^ b) & 255] ^ (n >>> 8);
  return (n ^ -1) >>> 0;
}
function chunk(name: string, data = new Uint8Array()) {
  const out = new Uint8Array(data.length + 12),
    view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(name), 4);
  out.set(data, 8);
  view.setUint32(data.length + 8, crc(out.subarray(4, data.length + 8)));
  return out;
}
const formatError = () => Error("Duhet PNG gri 16-bit në mm, 2:1, pa ndërthurje, me gjerësi 64–2048 px.");
export async function encodeDepth(d: Depth) {
  if (typeof CompressionStream === "undefined")
    throw Error("Ky shfletues nuk e mbështet eksportin PNG 16-bit.");
  const raw = new Uint8Array((d.width * 2 + 1) * d.height),
    v = new DataView(raw.buffer);
  for (let i = 0; i < d.meters.length; i++) {
    const mm = Math.round(1000 * d.meters[i]);
    v.setUint16(2 * i + 1 + Math.floor(i / d.width), mm > 0 && mm <= 65535 ? mm : 0);
  }
  const head = new Uint8Array(13),
    header = new DataView(head.buffer);
  header.setUint32(0, d.width);
  header.setUint32(4, d.height);
  head[8] = 16;
  const zip = await bounded(
    new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate")),
    raw.length + 65536,
  );
  return new Blob([signature, chunk("IHDR", head), chunk("IDAT", zip), chunk("IEND")], { type: "image/png" });
}
export async function decodeDepth(blob: Blob): Promise<Depth> {
  if (typeof DecompressionStream === "undefined")
    throw Error("Ky shfletues nuk mund ta lexojë thellësinë 16-bit.");
  if (blob.size > 6 * 1024 * 1024) throw formatError();
  const buf = new Uint8Array(await blob.arrayBuffer()),
    dv = new DataView(buf.buffer);
  if (!signature.every((v, i) => buf[i] === v)) throw formatError();
  let width = 0,
    height = 0,
    end = false;
  const blocks: ArrayBuffer[] = [];
  for (let k = 8; k + 12 <= buf.length;) {
    const len = dv.getUint32(k),
      start = k + 8,
      next = start + len;
    if (next + 4 > buf.length || dv.getUint32(next) !== crc(buf.subarray(k + 4, next))) throw formatError();
    const tag = String.fromCharCode(...buf.subarray(k + 4, k + 8));
    if (tag === "IHDR") {
      if (k !== 8 || len !== 13 || buf[start + 8] !== 16 || buf.slice(start + 9, next).some(n => n !== 0))
        throw formatError();
      width = dv.getUint32(start);
      height = dv.getUint32(start + 4);
      if (width < 64 || width > 2048 || height * 2 !== width) throw formatError();
    } else if (tag === "IDAT") {
      if (!width || blocks.length >= 4096) throw formatError();
      if (len) blocks.push(buf.buffer.slice(start, next));
    } else if (tag === "IEND") {
      if (len || next + 4 !== buf.length) throw formatError();
      end = true;
      break;
    } else if (!(buf[k + 4] & 32)) throw formatError();
    k = next + 4;
  }
  if (!width || !blocks.length || !end) throw formatError();
  const stride = width * 2 + 1;
  const raw = await bounded(
    new Blob(blocks).stream().pipeThrough(new DecompressionStream("deflate")),
    height * stride,
  );
  if (raw.length !== height * stride) throw formatError();
  const meters = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const start = y * stride,
      kind = raw[start];
    if (kind > 4) throw formatError();
    for (let j = 1; j < stride; j++) {
      const p = start + j;
      const a = j > 2 ? raw[p - 2] : 0,
        b = y ? raw[p - stride] : 0,
        c = y && j > 2 ? raw[p - 2 - stride] : 0;
      const pa = Math.abs(b - c),
        pb = Math.abs(a - c),
        pc = Math.abs(a + b - 2 * c);
      const predicted =
        kind === 0
          ? 0
          : kind === 1
            ? a
            : kind === 2
              ? b
              : kind === 3
                ? (a + b) >>> 1
                : pa <= pb && pa <= pc
                  ? a
                  : pb <= pc
                    ? b
                    : c;
      raw[p] += predicted;
      if (!(j & 1)) meters[y * width + (j >> 1) - 1] = (256 * raw[p - 1] + raw[p]) / 1000;
    }
  }
  if (!meters.some(d => d > 0.15)) throw Error("Harta nuk ka matje të vlefshme.");
  return { width, height, meters };
}
export async function loadDepth(url: string, signal: AbortSignal) {
  const result = await decodeDepth(await asset(url, signal, 6 * 1024 * 1024));
  check(signal);
  return result;
}

export function paintDepth(canvas: HTMLCanvasElement, depth: Depth) {
  const { width, height, meters } = depth;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const img = ctx.createImageData(width, height);
  const stops = [
    [252, 205, 112],
    [130, 211, 192],
    [44, 138, 168],
    [42, 75, 128],
    [28, 31, 61],
  ];
  const range = Math.max(
    1,
    meters.reduce((max, d) => Math.max(d, max), 0),
  );
  for (let i = 0; i < meters.length; i++) {
    const z = clamp((meters[i] / range) * 4, 0, 3.999),
      k = Math.floor(z);
    for (let ch = 0; ch < 3; ch++)
      img.data[i * 4 + ch] = meters[i] ? stops[k][ch] * (1 + k - z) + stops[k + 1][ch] * (z - k) : 6;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
