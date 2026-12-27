import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";
import type { Viewer } from "@photo-sphere-viewer/core";
import { degrees, radarOffset, wrap, type Floor, type MapScene, type Plan } from "@/lib/auraPlan";
import "./auraFloorBoard.css";

type Point = { x: number; y: number };
type Editor = {
  aim: boolean;
  onPlace(id: number, point: Point): void;
  onAim(point: Point, ratio: number): void;
  onImage(ratio: number | null): void;
};

function Radar({ offset, initial, viewer }: { offset: number; initial: number; viewer?: Viewer | null }) {
  const group = useRef<SVGGElement>(null);
  const cone = useRef<SVGPathElement>(null);
  const gradient = useId().replace(/:/g, "");
  useLayoutEffect(() => {
    // Rotate only one SVG group. No React state or independent render loop on drag.
    const turn = () => {
      const yaw = viewer?.getPosition().yaw ?? initial;
      group.current?.setAttribute(
        "transform",
        "rotate(" + wrap(offset + degrees(yaw)).toFixed(3) + " 80 80)",
      );
    };
    const field = () => {
      const half = (Math.max(1, Math.min(179, viewer?.state.hFov ?? 66)) * Math.PI) / 360;
      const dx = 74 * Math.sin(half),
        y = 80 - 74 * Math.cos(half);
      cone.current?.setAttribute(
        "d",
        "M80 80 L" + (80 - dx) + " " + y + " A74 74 0 0 1 " + (80 + dx) + " " + y + "Z",
      );
    };
    turn();
    field();
    viewer?.addEventListener("position-updated", turn);
    viewer?.addEventListener("zoom-updated", field);
    viewer?.addEventListener("size-updated", field);
    return () => {
      viewer?.removeEventListener("position-updated", turn);
      viewer?.removeEventListener("zoom-updated", field);
      viewer?.removeEventListener("size-updated", field);
    };
  }, [offset, initial, viewer]);
  return (
    <svg className="aura-radar" aria-hidden="true" viewBox="0 0 160 160">
      <defs>
        <radialGradient id={gradient}>
          <stop offset="0" stopColor="#ffbd37" stopOpacity=".98" />
          <stop offset="1" stopColor="#ffbb32" stopOpacity=".16" />
        </radialGradient>
      </defs>
      <g ref={group}>
        <path
          ref={cone}
          fill={"url(#" + gradient + ")"}
          stroke="#c8890d"
          strokeOpacity=".74"
          strokeWidth="1.25"
        />
        <path d="M80 55 L86 66 L74 66 Z" fill="#171716" stroke="#ffe391" strokeWidth="1.7" />
      </g>
    </svg>
  );
}

type Props = {
  vector?: { ratio: number; draw: (width: number, height: number) => React.ReactNode };
  plan: Plan;
  floor: Floor;
  scenes: readonly MapScene[];
  active: number | null;
  expanded?: boolean;
  onSelect(id: number): void;
  viewer?: Viewer | null;
  editor?: Editor;
};

export default function AuraFloorBoard({
  plan,
  floor,
  scenes,
  active,
  onSelect,
  viewer,
  editor,
  vector,
  expanded = false,
}: Props) {
  const frame = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const panned = useRef(false);
  const pan = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [loaded, setLoaded] = useState<{ src: string; ratio: number } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const drag = useRef<{ id: number; pointer: number; x: number; y: number; moved: boolean } | null>(null);
  const suppress = useRef(false);
  const imageRatio =
    vector?.ratio ?? (!floor.image ? 4 / 3 : loaded?.src === floor.image ? loaded.ratio : null);
  const ratio = imageRatio || 4 / 3;
  const scale = expanded ? zoom : 1;
  const width = Math.min(size.w, size.h * ratio) * scale;
  const height = width / ratio;
  const report = editor?.onImage;
  useEffect(() => {
    report?.(imageRatio);
  }, [report, imageRatio]);
  useLayoutEffect(() => {
    const target = frame.current;
    if (!target) return;
    const adjust = () => setSize({ w: target.clientWidth, h: target.clientHeight });
    adjust();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", adjust);
      return () => window.removeEventListener("resize", adjust);
    }
    const observer = new ResizeObserver(adjust);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  const relative = (x: number, y: number): Point | null => {
    const rect = surface.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return null;
    const pct = (value: number) => Math.max(0, Math.min(100, Math.round(value * 10000) / 100));
    return { x: pct((x - rect.left) / rect.width), y: pct((y - rect.top) / rect.height) };
  };
  const current = scenes.find(s => s.id === active);
  const marker = current && plan.pins[current.id];
  const visible = !!marker && marker.floor === floor.id;
  useLayoutEffect(() => {
    if (!expanded) setZoom(1);
  }, [expanded]);
  useLayoutEffect(() => {
    if (editor) return;
    const el = frame.current;
    if (!el) return;
    // Zoom the drawing, never the pin hit areas. Keep the active room in sight.
    el.scrollLeft = width * (visible ? marker.x / 100 : 0.5) - el.clientWidth / 2;
    el.scrollTop = height * (visible ? marker.y / 100 : 0.5) - el.clientHeight / 2;
  }, [width, height, floor.id, active, visible, marker?.x, marker?.y, !!editor]);
  const offset = visible && current && imageRatio ? radarOffset(current, plan, ratio) : null;
  const tooltip = hover == null ? null : scenes.find(s => s.id === hover);
  const markerPos = (pin: Point) => ({ left: pin.x + "%", top: pin.y + "%" });
  return (
    <div className={"aura-board-box" + (vector ? " au-vector" : "")}>
      <div
        className={"aura-board" + (scale > 1 ? " can-pan" : "")}
        ref={frame}
        onClickCapture={e => {
          if (vector && panned.current && e.detail) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
        onPointerDown={e => {
          panned.current = false;
          if (
            scale <= 1 ||
            e.pointerType !== "mouse" ||
            e.button !== 0 ||
            (e.target as Element).closest("button")
          )
            return;
          const el = e.currentTarget;
          pan.current = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            left: el.scrollLeft,
            top: el.scrollTop,
          };
          if (!vector) el.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          const p = pan.current;
          if (!p || p.id !== e.pointerId) return;
          if (vector && !panned.current) {
            if (Math.hypot(p.x - e.clientX, p.y - e.clientY) < 5) return;
            panned.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
          }
          e.currentTarget.scrollLeft = p.left + p.x - e.clientX;
          e.currentTarget.scrollTop = p.top + p.y - e.clientY;
        }}
        onPointerLeave={() => {
          if (!panned.current && vector) pan.current = null;
        }}
        onPointerUp={() => {
          pan.current = null;
        }}
        onPointerCancel={() => {
          pan.current = null;
        }}
        onLostPointerCapture={() => {
          pan.current = null;
        }}
      >
        <div
          ref={surface}
          className={"aura-surface" + (imageRatio && floor.image ? " has-image" : "")}
          style={{ width, height, cursor: editor && imageRatio ? "crosshair" : undefined }}
          onClick={e => {
            if (!editor || !imageRatio || active === null || (e.target as Element).closest("button")) return;
            const pt = relative(e.clientX, e.clientY);
            if (!pt) return;
            if (editor.aim) editor.onAim(pt, ratio);
            else editor.onPlace(active, pt);
          }}
        >
          {vector && width > 0 && vector.draw(width, height)}
          {floor.image && !vector && (
            <img
              key={floor.image}
              src={floor.image}
              alt={"Planimetria · " + floor.name}
              referrerPolicy="no-referrer"
              draggable={false}
              decoding="async"
              style={{ visibility: imageRatio ? "visible" : "hidden" }}
              onLoad={e => {
                const img = e.currentTarget;
                setLoaded({
                  src: floor.image,
                  ratio: img.naturalHeight ? img.naturalWidth / img.naturalHeight : 0,
                });
              }}
              onError={() => setLoaded({ src: floor.image, ratio: 0 })}
            />
          )}
          {imageRatio !== null && (
            <>
              {visible && current && offset !== null && (
                <div className="aura-beam" style={markerPos(marker)}>
                  <Radar offset={offset} viewer={viewer} initial={current.initialYaw ?? 0} />
                </div>
              )}
              {scenes.map((scene, i) => {
                const pin = plan.pins[scene.id];
                if (!pin || pin.floor !== floor.id) return null;
                const selected = scene.id === active;
                const movable = !!editor && !editor.aim && !!imageRatio;
                const reset = (e: React.PointerEvent<HTMLButtonElement>) => {
                  if (drag.current?.pointer !== e.pointerId) return;
                  drag.current = null;
                  e.currentTarget.style.removeProperty("translate");
                };
                return (
                  <button
                    key={scene.id}
                    type="button"
                    className={"aura-pin" + (selected ? " is-active" : "")}
                    style={{
                      ...markerPos(pin),
                      touchAction: movable ? "none" : "manipulation",
                      cursor: movable ? "grab" : "pointer",
                    }}
                    aria-current={selected ? "location" : undefined}
                    aria-label={scene.title + " · " + (i + 1)}
                    onMouseEnter={() => setHover(scene.id)}
                    onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(scene.id)}
                    onBlur={() => setHover(null)}
                    onPointerDown={e => {
                      suppress.current = false;
                      if (!movable || !e.isPrimary || e.button !== 0) return;
                      e.currentTarget.setPointerCapture(e.pointerId);
                      drag.current = {
                        id: scene.id,
                        pointer: e.pointerId,
                        x: e.clientX,
                        y: e.clientY,
                        moved: false,
                      };
                    }}
                    onPointerMove={e => {
                      const start = drag.current;
                      if (!start || start.pointer !== e.pointerId || start.id !== scene.id) return;
                      const dx = e.clientX - start.x,
                        dy = e.clientY - start.y;
                      if (!start.moved && Math.hypot(dx, dy) < 4) return;
                      start.moved = true;
                      e.currentTarget.style.translate = dx + "px " + dy + "px";
                    }}
                    onPointerCancel={reset}
                    onLostPointerCapture={reset}
                    onPointerUp={e => {
                      if (drag.current?.pointer === e.pointerId && drag.current.moved) {
                        suppress.current = true;
                        const pt = relative(e.clientX, e.clientY);
                        if (pt && movable) editor.onPlace(scene.id, pt);
                      }
                      reset(e);
                    }}
                    onClick={e => {
                      e.stopPropagation();
                      if (suppress.current && e.detail) {
                        suppress.current = false;
                        return;
                      }
                      if (editor?.aim) editor.onAim(pin, ratio);
                      else onSelect(scene.id);
                    }}
                  >
                    <span>{i + 1}</span>
                  </button>
                );
              })}
              {tooltip && plan.pins[tooltip.id]?.floor === floor.id && (
                <span
                  className="aura-map-hint"
                  style={{
                    left: "clamp(25%, " + plan.pins[tooltip.id].x + "%, 75%)",
                    top: plan.pins[tooltip.id].y + "%",
                    transform:
                      plan.pins[tooltip.id].y < 22
                        ? "translate(-50%, 19px)"
                        : "translate(-50%, calc(-100% - 19px))",
                  }}
                >
                  {tooltip.title}
                </span>
              )}
            </>
          )}
        </div>
      </div>
      {expanded && (
        <div className="aura-plan-zoom">
          <button
            type="button"
            disabled={zoom <= 1}
            onClick={() => setZoom(n => Math.max(1, n - 0.5))}
            aria-label="Largo planin"
          >
            <Minus size={16} />
          </button>
          <button type="button" onClick={() => setZoom(1)} aria-label="Përshtat planin">
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            disabled={zoom >= 4}
            onClick={() => setZoom(n => Math.min(4, n + 0.5))}
            aria-label="Afro planin"
          >
            <Plus size={16} />
          </button>
        </div>
      )}
      {imageRatio === null && (
        <span className="aura-map-note" role="status">
          Po hapet plani…
        </span>
      )}
      {imageRatio === 0 && (
        <span className="aura-map-note" role="status">
          Figura nuk u hap · Pamje skematike
        </span>
      )}
    </div>
  );
}
