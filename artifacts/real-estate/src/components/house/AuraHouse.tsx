import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Camera,
  ChevronDown,
  Grid2X2,
  LocateFixed,
  MapPin,
  Minus,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import type { MapScene, Plan } from "@/lib/auraPlan";
import { houseData, covers, type Depth } from "@/lib/house/geometry";
import { renderHouse } from "@/lib/house/render";
import { getAuraDeviceProfile } from "@/lib/auraPerformance";
import "./house.css";

type Props = {
  plan: Plan;
  scenes: MapScene[];
  active: number;
  close: () => void;
  go: (id: number) => void;
  test?: { id: number; data: Depth };
  editor?: boolean;
};
export default function AuraHouse({ plan, scenes, active, close, go, test, editor }: Props) {
  const levels = useMemo(() => houseData(plan).levels.filter(l => l.rooms.length), [plan]);
  const [level, setLevel] = useState(
    () => levels.find(l => l.floor === plan.pins[active]?.floor)?.floor ?? levels[0]?.floor ?? "",
  );
  const visible = useMemo(() => levels.filter(l => !level || l.floor === level), [levels, level]);
  const [photos, setPhotos] = useState(() => editor || !getAuraDeviceProfile().isSlowConnection);
  const [status, report] = useState("");
  const [failed, setFailed] = useState(false);
  const host = useRef<HTMLDivElement>(null),
    wrap = useRef<HTMLDivElement>(null);
  const pins = useRef(new Map<number, HTMLButtonElement>());
  const api = useRef<ReturnType<typeof renderHouse> | undefined>(undefined);
  const callbacks = useRef({ go, close });
  callbacks.current = { go, close };
  const options = useMemo(
    () =>
      scenes
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => {
          const p = plan.pins[s.id];
          return (
            p && visible.some(l => l.floor === p.floor && l.rooms.some(r => covers(r.polygon, p.x, p.y)))
          );
        }),
    [visible, scenes, plan],
  );
  useLayoutEffect(() => {
    const container = host.current;
    if (!container || !options.length || failed) return;
    try {
      const model = renderHouse({
        container,
        scenes,
        plan,
        levels: visible,
        active,
        pins: pins.current,
        photos,
        test,
        onNavigate: id => callbacks.current.go(id),
        report,
        fail: () => setFailed(true),
      });
      api.current = model;
      return () => {
        model.destroy();
        api.current = undefined;
      };
    } catch {
      setFailed(true);
    }
  }, [visible, active, plan, scenes, photos, failed, options.length, test]);
  useEffect(() => {
    const root = wrap.current;
    if (!root) return;
    const prior = document.activeElement;
    root.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        callbacks.current.close();
        return;
      }
      if (e.key === "Tab") {
        const controls = Array.from(
          root.querySelectorAll<HTMLElement>("button:not(:disabled),select"),
        ).filter(c => c.offsetWidth && getComputedStyle(c).visibility !== "hidden");
        const first = controls[0],
          last = controls[controls.length - 1];
        if (
          !root.contains(document.activeElement) ||
          document.activeElement === root ||
          document.activeElement === (e.shiftKey ? first : last)
        ) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
        }
        return;
      }
      if ((e.target as Element)?.closest?.("select,input") || e.altKey || e.ctrlKey || e.metaKey) return;
      const m = api.current;
      if (e.key === "ArrowLeft") m?.rotate(-10, 0);
      else if (e.key === "ArrowRight") m?.rotate(10, 0);
      else if (e.key === "ArrowDown") m?.rotate(0, -10);
      else if (e.key === "ArrowUp") m?.rotate(0, 10);
      else if (e.key === "+" || e.key === "=") m?.scale(1.18);
      else if (e.key === "-") m?.scale(0.85);
      else if (e.key === "Home") m?.reset();
      else return;
      e.stopImmediatePropagation();
      e.preventDefault();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      if (prior instanceof HTMLElement && prior.isConnected && root.contains(document.activeElement))
        prior.focus({ preventScroll: true });
    };
  }, []);
  const usable = !failed && !!options.length;
  return (
    <div
      ref={wrap}
      role="dialog"
      aria-modal="true"
      aria-label="Dollhouse 3D"
      tabIndex={-1}
      className="ah-shell"
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <header>
        <Box size={20} />
        <strong>Dollhouse 3D</strong>
        <label className="ah-select">
          <select aria-label="Kati në 3D" value={level} onChange={e => setLevel(e.target.value)}>
            {levels.length > 1 && <option value="">Të gjitha katet</option>}
            {levels.map(l => (
              <option key={l.floor} value={l.floor}>
                {plan.floors.find(f => f.id === l.floor)?.name}
              </option>
            ))}
          </select>
          <ChevronDown size={15} />
        </label>
        <button type="button" aria-label="Mbyll 3D" onClick={close}>
          <X size={21} />
        </button>
      </header>
      <div className="ah-stage" ref={host}>
        {usable ? (
          <>
            {options.map(({ s, i }) => (
              <button
                type="button"
                key={s.id}
                className="ah-pin"
                ref={el => {
                  if (el) pins.current.set(s.id, el);
                  else pins.current.delete(s.id);
                }}
                aria-current={s.id === active ? "location" : undefined}
                title={s.title}
                aria-label={"Hap " + s.title + " · " + (i + 1)}
                onClick={() => go(s.id)}
              >
                <span>{i + 1}</span>
              </button>
            ))}
            <div className="ah-axis">
              <button
                type="button"
                title="Pamja nga lart"
                aria-label="Pamja nga lart"
                onClick={() => api.current?.reset(true)}
              >
                <Grid2X2 size={17} />
              </button>
              <button
                type="button"
                title="Rikthe këndin"
                aria-label="Rikthe këndin"
                onClick={() => api.current?.reset()}
              >
                <RotateCcw size={17} />
              </button>
              <button
                type="button"
                title="Zmadho modelin"
                aria-label="Zmadho modelin"
                onClick={() => api.current?.scale(1.25)}
              >
                <Plus size={18} />
              </button>
              <button
                type="button"
                title="Zvogëlo modelin"
                aria-label="Zvogëlo modelin"
                onClick={() => api.current?.scale(0.8)}
              >
                <Minus size={18} />
              </button>
            </div>
            {status && (
              <span role="status" className="ah-info">
                {status}
              </span>
            )}
          </>
        ) : (
          <div role="status" className="ah-unavailable">
            {failed
              ? "Nuk u hap pamja WebGL. Zgjidh skenën nga lista poshtë."
              : "Ky kat nuk ka një dhomë të vlefshme. Kthehu në tur."}
          </div>
        )}
      </div>
      <footer>
        <MapPin size={17} />
        <label className="ah-select">
          <select
            aria-label="Hap skenën nga 3D"
            value=""
            onChange={e => e.target.value && go(Number(e.target.value))}
          >
            <option disabled value="">
              {editor ? "Zgjidh skenën" : "Hyr në dhomë"}
            </option>
            {options.map(({ s, i }) => (
              <option value={s.id} key={s.id}>
                {i + 1} · {s.title}
              </option>
            ))}
          </select>
          <ChevronDown size={14} />
        </label>
        <small>Zvarrit për rrotullim · Dy gishta për lëvizje dhe zmadhim</small>
        {usable && (
          <button
            type="button"
            className="ah-switch"
            aria-pressed={photos}
            aria-label="Fotot 360°"
            title="Fotot 360°"
            onClick={() => setPhotos(!photos)}
          >
            <Camera size={17} />
            <span>Foto</span>
          </button>
        )}
        <button
          type="button"
          aria-label="Kati aktual"
          title="Kati aktual"
          onClick={() => {
            setLevel(levels.find(l => l.floor === plan.pins[active]?.floor)?.floor ?? levels[0]?.floor ?? "");
            api.current?.reset();
          }}
        >
          <LocateFixed size={17} />
        </button>
      </footer>
    </div>
  );
}
