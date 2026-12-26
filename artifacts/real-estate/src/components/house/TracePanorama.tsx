import { useEffect, useRef, useState } from "react";
import { CornerUpLeft } from "lucide-react";
import {
  camera,
  clamp,
  fromGroundClick,
  validPolygon,
  covers,
  type Level,
  type XY,
} from "@/lib/house/geometry";
import type { MapScene, Plan } from "@/lib/auraPlan";
import { panorama } from "@/lib/house/media";
type Props = { scene: MapScene; plan: Plan; level: Level; accept: (polygon: XY[]) => void };
export default function TracePanorama({ scene, plan, level, accept }: Props) {
  const [open, show] = useState(false),
    [ready, loaded] = useState(false);
  const [msg, say] = useState("");
  const [dots, mark] = useState<XY[]>([]);
  const display = useRef<HTMLCanvasElement>(null);
  const drag = useRef<number | undefined>(undefined);
  const c = camera(plan, level, scene);
  const pin = plan.pins[scene.id];
  useEffect(() => {
    if (!open) return;
    const ctl = new AbortController();
    loaded(false);
    say("Po hapet panorama…");
    panorama(scene, 1536, ctl.signal)
      .then(img => {
        if (ctl.signal.aborted) return;
        const canvas = display.current;
        if (!canvas) return;
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.getContext("2d")!.drawImage(img, 0, 0);
        loaded(true);
        say("");
      })
      .catch(() => {
        if (!ctl.signal.aborted)
          say("Panorama nuk u hap. Kontrollo CORS dhe preview.webp ose vizato mbi plan.");
      });
    return () => ctl.abort();
  }, [scene.imageUrl, open]);
  if (!c)
    return <p className="as-warn">Për ta rindërtuar nga fotografia, cakto më parë drejtimin në planin 2D.</p>;
  const sorted = dots.slice().sort(([a], [b]) => a - b);
  const polygon = sorted.map(([u, v]) => fromGroundClick(c, level, u, v));
  const outside = polygon.some(([x, y]) => x < 0 || x > 100 || y < 0 || y > 100);
  const valid = !outside && validPolygon(polygon) && covers(polygon, pin.x, pin.y);
  function point(e: React.PointerEvent<HTMLDivElement>): XY {
    const b = e.currentTarget.getBoundingClientRect();
    return [clamp((e.clientX - b.left) / b.width, 0, 1), clamp((e.clientY - b.top) / b.height, 0.513, 0.991)];
  }
  return (
    <details className="as-trace" open={open} onToggle={e => show(e.currentTarget.open)}>
      <summary>Rindërto nga qoshet e fotos 360°</summary>
      <p>
        Te një panoramë e niveluar, shëno ku çdo qoshe vertikale prek dyshemenë. Përdor të paktën tri pika nën
        vijën e horizontit. Lartësia e kamerës përcakton distancat. Zvarrit pikat për korrigjim.
      </p>
      {msg && <p role="status">{msg}</p>}
      <div
        className="as-sweep"
        hidden={!ready}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0) return;
          const b = e.currentTarget.getBoundingClientRect();
          if ((e.clientY - b.top) / b.height <= 0.51) return;
          const [x, y] = point(e);
          const idx = dots.findIndex(([u, v]) => Math.hypot((x - u) * b.width, (y - v) * b.height) < 11);
          if (idx === -1 && dots.length === 48) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = idx === -1 ? dots.length : idx;
          if (idx === -1) mark([...dots, [x, y]]);
        }}
        onPointerMove={e => {
          const i = drag.current;
          if (i === undefined || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const pt = point(e);
          mark(old => old.map((q, j) => (j === i ? pt : q)));
        }}
        onLostPointerCapture={() => (drag.current = undefined)}
        onPointerUp={() => (drag.current = undefined)}
      >
        <canvas ref={display} />
        {dots.map(([x, y], i) => (
          <span key={i} style={{ left: x * 100 + "%", top: y * 100 + "%" }}>
            {i + 1}
          </span>
        ))}
      </div>
      {ready && (
        <>
          <p className={dots.length > 2 && !valid ? "as-warn" : "as-note"}>
            {outside
              ? "Konturi del jashtë figurës. Kontrollo lartësinë e kamerës, shkallën dhe pozicionin e pikës."
              : dots.length < 3
                ? "Qoshe të shënuara · " + dots.length
                : !valid
                  ? "Shëno të gjitha anët rreth kamerës."
                  : "Kontrollo konturin në plan para se ta pranosh."}
          </p>
          <div className="as-row">
            <button
              type="button"
              className="ap-btn"
              disabled={!dots.length}
              onClick={() => mark(dots.slice(0, -1))}
            >
              <CornerUpLeft size={15} />
              Kthe qoshen
            </button>
            <button type="button" className="ap-btn" onClick={() => mark([])}>
              Pastro
            </button>
            <button
              type="button"
              className="ap-btn ap-gold"
              disabled={!valid}
              onClick={() => {
                accept(polygon);
                show(false);
              }}
            >
              Projekto në plan
            </button>
          </div>
        </>
      )}
    </details>
  );
}
