import type { Viewer } from "@photo-sphere-viewer/core";

type Connection = { saveData?: boolean; effectiveType?: string; downlink?: number; rtt?: number };

/** Use touch as well as width. A phone in landscape still has a phone's resource budget. */
export function getAuraDeviceProfile() {
  const width = typeof window === "undefined" ? 1200 : window.innerWidth;
  const nav = typeof navigator === "undefined" ? undefined :
    navigator as Navigator & { deviceMemory?: number; connection?: Connection };
  const memory = nav?.deviceMemory || 4;
  const cores = nav?.hardwareConcurrency || 4;
  const net = nav?.connection;
  const touch = !!nav?.maxTouchPoints && typeof window !== "undefined" &&
    (window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(hover: none)").matches);
  const isMobile = width <= 768 || touch;
  const isSlowConnection = !!net?.saveData || /^(slow-2g|2g|3g)$/.test(net?.effectiveType ?? "") ||
    (!!net?.downlink && net.downlink < 1.5) || (net?.rtt ?? 0) >= 300;
  return { width, memory, cores, isMobile, isLowMemory: memory <= 2 || cores <= 2,
    isSlowConnection, isDesktop: width >= 1024 };
}

const busyUntil = new WeakMap<Viewer, number>();
export const hasAuraFramePressure = (viewer: Viewer | null) =>
  !!viewer && (busyUntil.get(viewer) ?? 0) > performance.now();

/** Only sample frames PSV was already drawing. Long idle gaps are not slow frames. */
export function observeAuraFrames(viewer: Viewer) {
  let last = 0, count = 0, elapsed = 0, slow = 0;
  const reset = () => { last = count = elapsed = slow = 0; };
  const sample = () => {
    const now = performance.now();
    const gap = now - last;
    if (gap > 150 || document.hidden) reset();
    if (last && gap > 2) {
      elapsed += gap;
      count++;
      if (gap > 34) slow++;
      if (count === 8) {
        // Skip speculative work for a short cooldown, never the requested frame.
        if (slow >= 4 && elapsed > 8 * 34) busyUntil.set(viewer, now + 6000);
        else if (slow === 0 && elapsed < 8 * 23) busyUntil.delete(viewer);
        reset();
      }
    }
    last = now;
  };
  viewer.addEventListener("render", sample);
  document.addEventListener("visibilitychange", reset);
  return () => {
    viewer.removeEventListener("render", sample);
    document.removeEventListener("visibilitychange", reset);
    busyUntil.delete(viewer);
  };
}
