import { getAuraManifestUrl, parseAuraManifest } from "./auraTileAssets";
import type { CheckScene, TourFinding } from "./auraTourChecks";

export type MediaProgress = {
  scenes: number; files: number; tiled: number; original: number; findings: TourFinding[];
};
export const emptyProgress = (): MediaProgress => ({ scenes: 0, files: 0, tiled: 0, original: 0, findings: [] });
type Asset = { url: string; label: string };
type Result = { status: number; manifest?: unknown; invalid?: boolean };

function cancelled() { return new DOMException("Kontrolli u ndal", "AbortError"); }

/** Only invoked by an admin action. Never touches PSV's playback cache or changes its fallback choice. */
async function probe(url: string, signal: AbortSignal, manifest = false): Promise<Result> {
  if (signal.aborted) throw cancelled();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, 7500);
  try {
    const target = new URL(url, document.baseURI);
    if (!/^https?:$/.test(target.protocol)) return { status: 0 };
    const options: RequestInit = { signal: controller.signal, credentials: "omit", mode: "cors",
      cache: "no-store", referrerPolicy: "no-referrer" };
    let response = await fetch(target.href, { ...options, method: manifest ? "GET" : "HEAD" });
    if (!manifest && [405, 501].includes(response.status)) {
      response = await fetch(target.href, { ...options, headers: { Range: "bytes=0-15" } });
    }
    const status = response.status;
    const type = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (manifest && response.ok) {
      if (Number(response.headers.get("content-length")) > 256 * 1024) {
        await response.body?.cancel();
        return { status, invalid: true };
      }
      try { return { status, manifest: await response.json() }; }
      catch { return { status, invalid: true }; }
    }
    await response.body?.cancel();
    const invalid = response.ok && (response.headers.get("content-length") === "0" || status === 204 ||
      type.startsWith("text/") || type.includes("application/json"));
    return { status, invalid };
  } catch {
    if (signal.aborted) throw cancelled();
    return { status: 0 };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

export async function checkMedia(scenes: readonly CheckScene[], full: boolean,
  signal: AbortSignal, update: (state: MediaProgress) => void) {
  const state = emptyProgress();
  const publish = () => {
    if (signal.aborted) throw cancelled();
    update({ ...state, findings: [...state.findings] });
  };
  for (const scene of scenes) {
    if (signal.aborted) throw cancelled();
    const assets: Asset[] = [];
    const issues: string[] = [];
    let total = 0;
    const warn = (message: string) => { total++; if (issues.length < 4) issues.push(message); };
    const src = scene.image_url.trim();
    if (scene.thumbnail_url?.trim()) assets.push({ url: scene.thumbnail_url.trim(), label: "Miniatura" });
    if (src) {
      let manifest: string | null = null;
      try { manifest = getAuraManifestUrl(src); } catch { /* Invalid URL reported by probe. */ }
      const explicit = !!manifest && /\/manifest\.json$/i.test(new URL(src, document.baseURI).pathname);
      let panorama: ReturnType<typeof parseAuraManifest>["panorama"] | undefined;
      if (manifest) {
        const result = await probe(manifest, signal, true);
        state.files++;
        if (result.status >= 200 && result.status < 300) {
          try { panorama = parseAuraManifest(result.manifest, manifest, explicit ? null : src).panorama; }
          catch { warn("Manifesti është i pavlefshëm."); }
        } else if (explicit || ![404, 410].includes(result.status)) {
          warn(result.status === 404 || result.status === 410 ? "Mungon manifesti." :
            "Manifesti nuk u verifikua" + (result.status ? " (HTTP " + result.status + ")." : " (rrjet ose CORS)."));
        }
      }
      if (panorama && "levels" in panorama && panorama.baseUrl) {
        state.tiled++;
        assets.push({ url: panorama.baseUrl, label: "Preview" });
        const u = (((scene.initial_yaw ?? 0) / (2 * Math.PI) + .5) % 1 + 1) % 1;
        const v = Math.max(0, Math.min(1, .5 - (scene.initial_pitch ?? 0) / Math.PI));
        panorama.levels.forEach(({ cols, rows }, level) => {
          const add = (col: number, row: number) => {
            const url = panorama.tileUrl(col, row, level);
            if (url) assets.push({ url, label: "level" + level + "/" + col + "_" + row + ".webp" });
          };
          if (full) {
            for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) add(col, row);
          } else add(Math.min(cols - 1, Math.floor(u * cols)), Math.min(rows - 1, Math.floor(v * rows)));
        });
      } else if (!explicit) {
        // A JPG without an optional manifest is a valid standalone panorama.
        assets.push({ url: src, label: "Panorama" });
        state.original++;
      }
    }
    let next = 0;
    const worker = async () => {
      while (next < assets.length) {
        const asset = assets[next++];
        const r = await probe(asset.url, signal);
        if (signal.aborted) throw cancelled();
        state.files++;
        if (r.status === 404 || r.status === 410) warn(asset.label + " mungon.");
        else if (r.invalid) warn(asset.label + " nuk duket imazh i vlefshëm.");
        else if (r.status < 200 || r.status >= 300) warn(asset.label +
          (r.status ? " nuk u verifikua (HTTP " + r.status + ")." : " nuk u verifikua (rrjet ose CORS)."));
        if (state.files % 20 === 0) publish();
        if (r.status === 429) {
          // Stop queuing work when the host asks us to back off.
          throw new Error("Serveri kufizoi kërkesat. Provo përsëri më vonë.");
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (total) state.findings.push({ sceneId: scene.id, kind: "media", action: "image",
      message: issues.join(" ") + (total > issues.length ? " Edhe " + (total - issues.length) + " skedarë për kontroll." : "") });
    state.scenes++;
    publish();
  }
  return state;
}
