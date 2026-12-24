import { AbstractPlugin, CONSTANTS, SYSTEM, type Viewer, type events } from "@photo-sphere-viewer/core";

import type { VirtualTourLink, VirtualTourPlugin } from "@photo-sphere-viewer/virtual-tour-plugin";

type FloorPoint = { yaw: number; pitch: number };
const REFERENCE_PITCH = 35 * Math.PI / 180;
const hotspotAngle = (pitch: number) =>
  Math.min(Math.PI / 2, Math.abs(pitch));
const isViewerControl = (target: EventTarget | null) =>
  target instanceof Element && !!target.closest(
    ".psv--capture-event,button,a,input,select,textarea,[role='button']",
  );

/** A bounded visual estimate; pitch is not a measured 3D distance on stairs. */
export function getAura360HotspotDepthScale(pitch: number): number {
  if (!Number.isFinite(pitch)) return 1;
  const perspective = Math.min(1,
    Math.sin(hotspotAngle(pitch)) / Math.sin(REFERENCE_PITCH),
  );
  // Floor rings may shrink further; keep elevated links readable on stairs.
  const minimumScale = pitch < 0 ? 0.34 : 0.52;
  return Math.max(minimumScale, perspective);
}

export function getAura360HotspotFlattening(pitch: number): number {
  if (!Number.isFinite(pitch)) return 1;
  return Math.max(0.7, Math.min(2.1,
    Math.sin(hotspotAngle(pitch)) / Math.sin(REFERENCE_PITCH),
  ));
}

/** Register BEFORE VirtualTourPlugin/MarkersPlugin in each viewer's plugin list. */
export class AuraHotspotPickingPlugin extends AbstractPlugin {
  static override readonly id = "aura-hotspot-picking";

  private readonly feedbackStyle: HTMLStyleElement;
  private highlighted: HTMLElement | null = null;
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private cursor: HTMLDivElement | undefined;
  private hoverFrame: number | undefined;
  private lastMove: PointerEvent | undefined;
  private blockClick = false;
  private readonly pointers = new Set<number>();
  private press: {
    id: number; x: number; y: number; cancelled: boolean;
    started: number; visual: HTMLElement | null;
  } | null = null;

  constructor(viewer: Viewer) {
    super(viewer);
    // VirtualTourPlugin installs its click handler in its constructor too.
    // Registration here ensures this correction runs before its navigation.
    viewer.addEventListener("click", this.onClick);

    // Scope feedback to this viewer. No changes to either component's CSS are needed.
    this.feedbackStyle = document.createElement("style");
    this.feedbackStyle.textContent = `
      .aura360-hotspot-feedback .aura360-floor-cursor {
        position: absolute; top: 0; left: 0; pointer-events: none;
        width: 32px; height: 32px; box-sizing: border-box; z-index: 4;
        border: 2px solid rgba(255,255,255,.9); border-radius: 50%;
        background: rgba(255,255,255,.16); box-shadow: 0 1px 5px rgba(0,0,0,.35);
      }
      .aura360-hotspot-feedback .aura360-navigation-hotspot
      .aura360-navigation-hotspot__visual:is(:hover, :active) .aura360-hotspot-ring {
        fill: rgba(255, 255, 255, 0.30);
      }
      .aura360-hotspot-feedback .aura360-navigation-hotspot
      .aura360-navigation-hotspot__visual:is([data-aura-feedback="hover"], :focus-visible)
      .aura360-hotspot-ring {
        fill: rgba(255, 255, 255, 0.42);
      }
      .aura360-hotspot-feedback .aura360-navigation-hotspot
      .aura360-navigation-hotspot__visual[data-aura-feedback="press"] .aura360-hotspot-ring {
        fill: rgba(255, 255, 255, 0.62);
      }
    `;
    viewer.container.classList.add("aura360-hotspot-feedback");
    viewer.container.append(this.feedbackStyle);
    viewer.container.addEventListener("pointerdown", this.onPointerDown, { capture: true, passive: true });
    viewer.container.addEventListener("pointerleave", this.onPointerLeave);
    window.addEventListener("pointermove", this.onPointerMove, { capture: true, passive: true });
    window.addEventListener("pointerup", this.onPointerUp, { capture: true, passive: true });
    window.addEventListener("pointercancel", this.onPointerCancel, { capture: true, passive: true });
    window.addEventListener("blur", this.resetInteraction);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    viewer.addEventListener("panorama-load", this.resetInteraction);
    viewer.addEventListener("panorama-loaded", this.resetInteraction);
    viewer.addEventListener("panorama-error", this.resetInteraction);
    viewer.addEventListener("position-updated", this.onViewChange);
    viewer.addEventListener("zoom-updated", this.onViewChange);
    viewer.addEventListener("size-updated", this.onViewChange);
  }

  private hideCursor() {
    if (this.cursor && !this.cursor.hidden) this.cursor.hidden = true;
  }

  private stopHover() {
    if (this.hoverFrame !== undefined) cancelAnimationFrame(this.hoverFrame);
    this.hoverFrame = undefined;
    this.lastMove = undefined;
    this.hideCursor();
  }

  /** Invert the perspective projection. Avoid raycasting thousands of tile faces on hover. */
  private floorPoint(x: number, y: number, viewport: DOMRect): FloorPoint | null {
    const view = this.viewer.getPosition();
    const unit = Math.tan(this.viewer.state.vFov * Math.PI / 360) / viewport.height;
    const side = (2 * (x - viewport.left) - viewport.width) * unit;
    const up = (viewport.height - 2 * (y - viewport.top)) * unit;
    const ahead = Math.cos(view.pitch) - up * Math.sin(view.pitch);
    const height = Math.sin(view.pitch) + up * Math.cos(view.pitch);
    if (ahead <= 0 || height >= 0) return null;
    const pitch = Math.atan2(height, Math.hypot(side, ahead));
    return pitch < -0.16 && pitch > -1.43 ? { yaw: view.yaw + Math.atan2(side, ahead), pitch } : null;
  }

  private showCursor(x: number, y: number, pitch: number) {
    if (!this.cursor) {
      this.cursor = document.createElement("div");
      this.cursor.className = "aura360-floor-cursor";
      this.cursor.setAttribute("aria-hidden", "true");
      this.viewer.container.append(this.cursor);
    }
    this.cursor.hidden = false;
    const size = 0.65 + 0.55 * Math.sin(-pitch);
    this.cursor.style.transform = `translate3d(${x - 16}px,${y - 16}px,0) scale(${size},${size * Math.max(.33, Math.sin(-pitch))})`;
  }

  /** Exact rings always win. The wider floor zone only exists for real navigation links. */
  private findNearest(x: number, y: number, target: EventTarget | null, touch: boolean, hover = false): HTMLElement | null {
    if (!hover) this.hideCursor();
    if (!this.viewer.state.ready || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (isViewerControl(target)) return null;
    const root = this.viewer.container;
    const viewport = root.getBoundingClientRect();
    if (x < viewport.left || x > viewport.right || y < viewport.top || y > viewport.bottom) return null;
    const padding = touch ? 32 : 24;
    let best: HTMLElement | null = null;
    let bestDistance = Infinity;
    let floor: HTMLElement | null = null;
    let floorScore = Infinity;
    let point: FloorPoint | null | undefined;
    const limit = Math.min(175, Math.max(90, viewport.height * .29));
    const tour = this.viewer.getPlugin("virtual-tour") as VirtualTourPlugin | undefined;
    const current = tour?.getCurrentNode();
    const allowFloor = current && !this.viewer.state.loadingPromise && !root.closest('[aria-busy="true"]');

    for (const visual of root.querySelectorAll<HTMLElement>(".aura360-navigation-hotspot__visual")) {
      if (!visual.getClientRects().length || getComputedStyle(visual).visibility !== "visible") continue;
      const rect = visual.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || rect.right < viewport.left ||
          rect.left > viewport.right || rect.bottom < viewport.top || rect.top > viewport.bottom) continue;
      const dx = x - (rect.left + rect.width / 2);
      const dy = y - (rect.top + rect.height / 2);
      // These radii match the existing SVG ring, including its empty centre.
      // Add a small, bounded tolerance instead of using its 180x108 wrapper.
      const rx = Math.max(16, rect.width * 37 / 92) + padding;
      const ry = Math.max(14, rect.height * 15 / 54) + padding;
      const distance = dx * dx + dy * dy;
      if ((dx / rx) ** 2 + (dy / ry) ** 2 <= 1) {
        if (distance < bestDistance) { best = visual; bestDistance = distance; }
        continue;
      }
      if (best || !allowFloor || distance > limit * limit) continue;
      const element = visual.closest(".psv-virtual-tour-link") as (HTMLElement & { tourLink?: VirtualTourLink }) | null;
      const link = element?.tourLink;
      if (!link || !link.nodeId || current.id === link.nodeId || String(link.data?.fromSceneId) !== current.id) continue;
      const pitch = link.data?.rawPitch, yaw = link.data?.rawYaw;
      if (!Number.isFinite(pitch) || !Number.isFinite(yaw) || pitch > -.14 || pitch < -1.43) continue;
      if (point === undefined) point = this.floorPoint(x, y, viewport);
      if (!point) continue;
      // Use a cone and the ratio of estimated floor distances. The camera height
      // cancels out. Wrap yaw at ±π and reject stairs and links across the room.
      const cos = Math.cos(point.yaw - yaw);
      if (cos < .93 || Math.abs(point.pitch - pitch) > .32) continue;
      const ratio = Math.tan(pitch) / Math.tan(point.pitch);
      if (ratio < .48 || ratio > 2.08) continue;
      const score = (1 - cos) * 2 + (point.pitch - pitch) ** 2 + distance / (limit * limit) * .04;
      if (score < floorScore) { floor = visual; floorScore = score; }
    }
    if (hover && !best && floor && point) this.showCursor(x - viewport.left, y - viewport.top, point.pitch);
    else this.hideCursor();
    return best ?? floor;
  }

  private setFeedback(visual: HTMLElement | null, phase: "hover" | "press" = "hover"): void {
    if (this.feedbackTimer !== null) {
      clearTimeout(this.feedbackTimer);
      this.feedbackTimer = null;
    }
    if (this.highlighted === visual && visual?.dataset.auraFeedback === phase) return;
    if (this.highlighted !== visual) this.highlighted?.removeAttribute("data-aura-feedback");
    this.highlighted = visual;
    if (visual) visual.dataset.auraFeedback = phase;
  }

  private flashFeedback(visual: HTMLElement | null, touch: boolean): void {
    this.setFeedback(visual, "press");
    if (visual) {
      this.feedbackTimer = setTimeout(() => {
        this.setFeedback(!touch && visual.isConnected ? visual : null);
      }, 180);
    }
  }

  private moved(x: number, y: number): boolean {
    const threshold = CONSTANTS.MOVE_THRESHOLD * SYSTEM.pixelRatio;
    return !!this.press && (Math.abs(x - this.press.x) >= threshold ||
      Math.abs(y - this.press.y) >= threshold);
  }

  private readonly onPointerDown = (event: PointerEvent) => {
    this.stopHover();
    this.pointers.add(event.pointerId);
    this.blockClick = this.pointers.size !== 1 || event.button !== 0 || isViewerControl(event.target);
    if (this.pointers.size !== 1 || event.button !== 0) {
      if (this.press) this.press.cancelled = true;
      this.setFeedback(null);
      return;
    }
    // Pick once, where the user pressed. Inertia can move the ring before release.
    const hit = this.findNearest(event.clientX, event.clientY, event.target, event.pointerType === "touch");
    this.press = { id: event.pointerId, x: event.clientX, y: event.clientY,
      cancelled: this.blockClick, started: event.timeStamp,
      visual: hit?.closest(".psv-virtual-tour-link") ? hit : null };
    this.setFeedback(hit, "press");
  };

  private readonly updateHover = () => {
    this.hoverFrame = undefined;
    const event = this.lastMove;
    this.lastMove = undefined;
    if (!event || this.press || this.pointers.size) return;
    this.setFeedback(this.findNearest(event.clientX, event.clientY, event.target, false, true));
  };

  private readonly onPointerMove = (event: PointerEvent) => {
    if (this.press) {
      if (this.press.id !== event.pointerId) return;
      if (this.moved(event.clientX, event.clientY)) this.press.cancelled = true;
      if (this.press.cancelled) {
        this.setFeedback(null);
        return;
      }
      this.setFeedback(this.press.visual ?? this.findNearest(event.clientX, event.clientY, event.target,
        event.pointerType === "touch"), "press");
    } else if (event.pointerType !== "touch" && event.buttons === 0 && this.pointers.size === 0) {
      const inside = event.target instanceof Node && this.viewer.container.contains(event.target);
      if (!inside || isViewerControl(event.target)) { this.stopHover(); this.setFeedback(null); return; }
      this.lastMove = event;
      if (this.hoverFrame === undefined) this.hoverFrame = requestAnimationFrame(this.updateHover);
    }
  };

  private readonly onPointerUp = (event: PointerEvent) => {
    this.pointers.delete(event.pointerId);
    if (!this.press || this.press.id !== event.pointerId) return;
    const { visual, started } = this.press;
    const touch = event.pointerType === "touch";
    const cancelled = this.press.cancelled || this.moved(event.clientX, event.clientY);
    this.press = null;
    this.blockClick ||= cancelled;
    if (this.blockClick) { this.setFeedback(null); return; }
    if (!visual) {
      // Editor markers and clicks outside a tour link still belong to PSV.
      this.flashFeedback(this.findNearest(event.clientX, event.clientY, event.target, touch), touch);
      return;
    }

    // Commit a completed tap exactly once. PSV can otherwise discard a second
    // quick click as a double-click, or pick a different ring at release.
    this.blockClick = true;
    const root = this.viewer.container;
    const tour = this.viewer.getPlugin("virtual-tour") as VirtualTourPlugin | undefined;
    const node = tour?.getCurrentNode();
    const element = visual.closest(".psv-virtual-tour-link") as (HTMLElement & { tourLink?: VirtualTourLink }) | null;
    const link = element?.tourLink;
    if (!tour || !node || !link || !node.links?.includes(link) || link.nodeId === node.id ||
        !this.viewer.state.ready || !root.contains(visual) || root.closest('[aria-busy="true"]') ||
        event.button !== 0 || isViewerControl(event.target) ||
        (touch && event.timeStamp - started >= CONSTANTS.LONGTOUCH_DELAY)) {
      this.setFeedback(null);
      return;
    }
    this.flashFeedback(visual, touch);
    void tour.setCurrentNode(link.nodeId, undefined, link);
  };

  private readonly onPointerCancel = (event: PointerEvent) => {
    if (this.pointers.has(event.pointerId)) this.blockClick = true;
    this.stopHover();
    this.pointers.delete(event.pointerId);
    if (this.press?.id === event.pointerId) this.press = null;
    this.setFeedback(null);
  };

  private readonly onPointerLeave = () => {
    this.stopHover();
    if (this.press) this.press.cancelled = true;
    this.setFeedback(null);
  };

  private readonly onViewChange = (event: Event) => {
    this.stopHover();
    // A camera update is not a drag. Only pointer movement cancels a tap
    // during rotation. Zoom, resize and multi-touch still cancel it.
    if (event.type === "position-updated" && this.press?.visual && !this.press.cancelled) return;
    if (this.press) this.press.cancelled = true;
    this.setFeedback(null);
  };

  private readonly resetInteraction = () => {
    this.stopHover();
    this.press = null;
    this.pointers.clear();
    this.blockClick = false;
    this.setFeedback(null);
  };

  private readonly onVisibilityChange = () => {
    if (document.hidden) this.resetInteraction();
  };

  private readonly onClick = (event: events.ClickEvent) => {
    const data = event.data;
    if (!this.viewer.state.ready || data.rightclick ||
        !Number.isFinite(data.clientX) || !Number.isFinite(data.clientY)) return;
    const target = data.target instanceof Element ? data.target : null;
    if (isViewerControl(target)) return;
    if (this.blockClick || this.press?.cancelled || this.pointers.size > 1) {
      if (target?.closest(".aura360-navigation-hotspot")) data.target = this.viewer.container;
      return;
    }
    const touch = data.originalEvent?.type.startsWith("touch") ?? false;
    // Some touch browsers report the viewer click before pointerup.
    const best = this.press?.visual ?? this.findNearest(data.clientX, data.clientY, target, touch);
    if (this.press?.visual) this.blockClick = true;
    this.flashFeedback(best, touch);
    if (best) {
      // Preserve the plugin's own link/marker callback, calibration and transition.
      data.target = best;
    } else if (target?.closest(".aura360-navigation-hotspot")) {
      data.target = this.viewer.container;
    }
  };

  override destroy(): void {
    this.resetInteraction();
    this.viewer.removeEventListener("click", this.onClick);
    this.viewer.removeEventListener("panorama-load", this.resetInteraction);
    this.viewer.removeEventListener("panorama-loaded", this.resetInteraction);
    this.viewer.removeEventListener("panorama-error", this.resetInteraction);
    this.viewer.removeEventListener("position-updated", this.onViewChange);
    this.viewer.removeEventListener("zoom-updated", this.onViewChange);
    this.viewer.removeEventListener("size-updated", this.onViewChange);
    this.viewer.container.removeEventListener("pointerdown", this.onPointerDown, true);
    this.viewer.container.removeEventListener("pointerleave", this.onPointerLeave);
    window.removeEventListener("pointermove", this.onPointerMove, true);
    window.removeEventListener("pointerup", this.onPointerUp, true);
    window.removeEventListener("pointercancel", this.onPointerCancel, true);
    window.removeEventListener("blur", this.resetInteraction);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.viewer.container.classList.remove("aura360-hotspot-feedback");
    this.cursor?.remove();
    this.feedbackStyle.remove();
    super.destroy();
  }
}
