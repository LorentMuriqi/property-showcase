import { getAuraManifestUrl, parseAuraManifest } from "../auraTileAssets";
import type { MapScene } from "../auraPlan";

// Authoring only. Never enumerate the bucket, use credentials or try URLs
// from neighbouring scenes. A partial or thumbnail image is never a scan.
export const scanWidth = 1536;
export type InputKind = "original" | "tiles";
const MiB = 1024 * 1024;
function check(s: AbortSignal) {
  if (s.aborted) throw new DOMException("U anulua", "AbortError");
}
async function file(url: string, signal: AbortSignal, limit: number, refresh: boolean) {
  check(signal);
  const c = new AbortController(),
    abort = () => c.abort();
  const timer = setTimeout(abort, limit > 4 * MiB ? 60000 : 20000);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch(url, {
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: c.signal,
      cache: refresh ? "reload" : "default",
    });
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit)
      throw Error("R2");
    const reader = response.body.getReader();
    const parts: BlobPart[] = [];
    let size = 0;
    for (;;) {
      const q = await reader.read();
      if (q.done) break;
      if ((size += q.value.byteLength) > limit) throw Error("Madhësia");
      parts.push(q.value as Uint8Array<ArrayBuffer>);
    }
    if (!size) throw Error("Bosh");
    return new Blob(parts, { type: response.headers.get("content-type")?.split(";")[0] ?? "" });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    c.abort();
  }
}
export async function r2Panorama(
  scene: MapScene,
  signal: AbortSignal,
  refresh: boolean,
  preferred?: InputKind,
) {
  const src = scene.imageUrl?.trim();
  if (!src) throw Error("Mungon linku i panoramës.");
  const source = new URL(src, document.baseURI);
  if (!/^https?:$/.test(source.protocol)) throw Error("Përdor linkun e panoramës në R2.");
  const canvas = document.createElement("canvas");
  const w = (canvas.width = scanWidth);
  canvas.height = w / 2;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = "high";
  const small = ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4) <= 2;
  async function photo(url: string) {
    if (/\/(thumbnail|preview)\.webp$/i.test(new URL(url).pathname)) throw Error("Duhet origjinali");
    const data = await file(url, signal, (small ? 24 : 64) * MiB, refresh);
    check(signal);
    const image = await createImageBitmap(data, { resizeWidth: w, resizeQuality: "high" });
    try {
      check(signal);
      if (image.width !== w || Math.abs(image.height - w / 2) > 6)
        throw Error("Raporti i fotos duhet të jetë 2:1.");
      ctx.drawImage(image, 0, 0, w, w / 2);
    } finally {
      image.close();
    }
    return { canvas, kind: "original" as const };
  }
  const explicit = /\/manifest\.json$/i.test(source.pathname);
  if (!explicit && preferred !== "tiles") {
    try {
      return await photo(source.href);
    } catch {
      check(signal);
    }
  }
  const manifest = getAuraManifestUrl(source.href);
  if (!manifest) throw Error("Mungon një manifest i vlefshëm.");
  const data = await file(manifest, signal, 128 * 1024, refresh);
  const meta = parseAuraManifest(JSON.parse(await data.text()), manifest, explicit ? null : source.href);
  if (explicit && meta.originalUrl && preferred !== "tiles") {
    try {
      return await photo(meta.originalUrl);
    } catch {
      check(signal);
    }
  }
  if (preferred === "original") throw Error("Burimi i panoramës ndryshoi gjatë rindërtimit.");
  const pano = meta.panorama;
  if (!("levels" in pano) || !pano.levels?.length) throw Error("Mungojnë tiles");
  // Reconstruct one complete level, never patch in preview pixels.
  const index = pano.levels.findIndex(level => level.width >= w);
  if (index < 0) throw Error("Rezolucion i pamjaftueshëm");
  const { cols, rows, width } = pano.levels[index];
  if (cols * rows > 128) throw Error("Niveli ka shumë tiles");
  let cursor = 0;
  const ctl = new AbortController(),
    cancel = () => ctl.abort();
  signal.addEventListener("abort", cancel, { once: true });
  async function drawTiles() {
    while (cursor < cols * rows) {
      check(signal);
      const n = cursor++,
        x = n % cols,
        y = Math.floor(n / cols),
        url = pano.tileUrl(x, y, index);
      if (!url) throw Error("Tile pa adresë");
      const part = await file(url, ctl.signal, 4 * MiB, refresh);
      const image = await createImageBitmap(part);
      try {
        check(ctl.signal);
        if (image.width !== width / cols || image.height !== width / cols) throw Error("Tile i paplotë");
        ctx.drawImage(image, (x * w) / cols, (y * w) / cols, w / cols, w / cols);
      } finally {
        image.close();
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: small ? 1 : 3 }, drawTiles));
    check(signal);
    return { canvas, kind: "tiles" as const };
  } finally {
    ctl.abort();
    signal.removeEventListener("abort", cancel);
  }
}
