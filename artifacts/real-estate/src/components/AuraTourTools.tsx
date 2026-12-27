import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Viewer } from "@photo-sphere-viewer/core";
import {
  Box,
  Check,
  ChevronDown,
  Copy,
  Expand,
  Layers,
  Map as MapIcon,
  MapPin,
  Share2,
  Shrink,
  X,
} from "lucide-react";
import { initialPlan, readPlan, shareAddress, type MapScene } from "@/lib/auraPlan";
import HouseLoader from "./house/AuraHouseLoader";
import "./auraTourTools.css";

const AutoPlan = lazy(() =>
  import("./AutoPlan").catch(() => ({
    default: ({ close }: { close?: () => void }) => (
      <button type="button" onClick={close}>
        Plani nuk u hap · Mbyll
      </button>
    ),
  })),
);
// Only download the interactive board when the visitor asks for it.
const Board = lazy(() =>
  import("./AuraFloorBoard").catch(() => ({
    default: () => (
      <div role="status">Plani nuk u ngarkua. Mund të përdorësh listën e skenave më poshtë.</div>
    ),
  })),
);

type Props = {
  scenes: MapScene[];
  data?: unknown;
  active: number;
  viewer: Viewer | null;
  busy: { current: boolean };
  baseUrl?: string;
  go: (id: number) => Promise<void>;
  children?: ReactNode;
};

export function AuraTourTools({ scenes, data, active, viewer, busy, baseUrl, go, children }: Props) {
  const plan = useMemo(() => readPlan(data, scenes) ?? initialPlan(scenes), [data, scenes]);
  const levels = useMemo(() => {
    const placed = new Set(Object.values(plan.pins).map(pin => pin.floor));
    return plan.floors.filter(f => placed.has(f.id));
  }, [plan]);
  const current = plan.pins[active]?.floor;
  const [panel, setPanel] = useState<"map" | "share" | "3d" | null>(null);
  const sheet = plan.auto3d?.sheet;
  const automatic = !!(sheet?.enabled && sheet.data && scenes.length);
  const [original, setOriginal] = useState(false);
  const [large, setLarge] = useState(false);
  const [level, setLevel] = useState<string>();
  const floor = levels.find(f => f.id === level) ?? levels.find(f => f.id === current) ?? levels[0];
  const [link, setLink] = useState("");
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const copyId = useRef(0);

  useEffect(() => {
    setLevel(current);
    setLarge(false);
    setPanel(old => (old === "share" ? null : old));
  }, [current, active]);

  const close = () => {
    setPanel(null);
    setLarge(false);
    copyId.current++;
    trigger.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!panel) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      e.preventDefault();
      close();
    };
    // The loaded 3D viewer handles Escape on window first (e.g. the photo
    // inspector). Keep the loader dismissible while its code is in flight.
    if (panel === "3d") {
      document.addEventListener("keydown", key, true);
      return () => document.removeEventListener("keydown", key, true);
    }
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [panel]);

  const copy = async (url: string) => {
    const id = ++copyId.current;
    setNotice("");
    try {
      await navigator.clipboard.writeText(url);
      if (id === copyId.current) setNotice("Linku u kopjua");
    } catch {
      if (id !== copyId.current) return;
      setNotice("Zgjidhe dhe kopjoje linkun më poshtë");
      requestAnimationFrame(() => {
        if (id === copyId.current) input.current?.select();
      });
    }
  };
  const share = (button: HTMLButtonElement) => {
    if (panel === "share") {
      close();
      return;
    }
    trigger.current = button;
    setPanel("share");
    setLarge(false);
    setLink("");
    if (!viewer || !baseUrl || !viewer.state.ready || busy.current) {
      setNotice("Prit të përfundojë kalimi dhe provo përsëri.");
      return;
    }
    try {
      const position = viewer.getPosition();
      const url = shareAddress(baseUrl, { scene: active, ...position, zoom: viewer.getZoomLevel() });
      setLink(url);
      void copy(url);
    } catch {
      setNotice("Linku publik i turit mungon.");
    }
  };
  const navigate = (id: number) => {
    if (busy.current) return;
    setLarge(false);
    if (id !== active) void go(id);
  };
  const available =
    plan.auto3d && !plan.auto3d.legacyHouse
      ? plan.auto3d.enabled && !!plan.auto3d.key && scenes.length > 0
      : plan.house?.v === 1 &&
        plan.house.enabled === true &&
        Array.isArray(plan.house.levels) &&
        plan.house.levels.some(
          l => l && Array.isArray(l.rooms) && l.rooms.some(r => r && plan.pins[r.scene]?.floor === l.floor),
        );
  const showing3d = panel === "3d" && available;
  const vector = automatic && (!original || !floor);
  const shown = panel === "map" && (!!floor || vector);
  return (
    <div
      className={"aura-tools" + (showing3d ? " aura-house-open" : "")}
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      {showing3d && (
        <HouseLoader
          plan={plan}
          scenes={scenes}
          active={active}
          close={close}
          go={id => {
            if (!busy.current) {
              close();
              navigate(id);
            }
          }}
        />
      )}
      <div className="aura-tool-rail">
        {available && (
          <button
            type="button"
            className="aura-tool"
            aria-label="Dollhouse 3D"
            title="Dollhouse 3D"
            aria-expanded={showing3d}
            onClick={e => {
              trigger.current = e.currentTarget;
              setPanel("3d");
            }}
          >
            <Box size={19} />
          </button>
        )}
        {(!!levels.length || automatic) && (
          <button
            type="button"
            className="aura-tool"
            aria-label="Plani i katit"
            aria-expanded={!!shown}
            title="Plani i katit"
            onClick={e => {
              if (shown) {
                close();
                return;
              }
              trigger.current = e.currentTarget;
              setLevel(current);
              setOriginal(false);
              setPanel("map");
              setLarge(false);
            }}
          >
            <MapIcon size={19} />
          </button>
        )}
        {baseUrl && (
          <button
            type="button"
            className="aura-tool"
            title="Ndaje këtë pamje"
            aria-label="Ndaje këtë pamje"
            aria-expanded={panel === "share"}
            onClick={e => share(e.currentTarget)}
          >
            <Share2 size={18} />
          </button>
        )}
        {children}
      </div>
      {shown && vector && (
        <section
          aria-label="Planimetria interaktive"
          className={"aura-pop aura-plan-pop au-vector-pop" + (large ? " expanded" : "")}
        >
          <Suspense
            fallback={
              <div role="status" style={{ margin: "auto" }}>
                Po hapet plani…
              </div>
            }
          >
            <AutoPlan
              plan={plan}
              scenes={scenes}
              active={active}
              viewer={viewer}
              onSelect={navigate}
              expanded={large}
              resize={() => setLarge(!large)}
              close={close}
              manual={floor ? () => setOriginal(true) : undefined}
            />
          </Suspense>
        </section>
      )}
      {shown && !vector && floor && (
        <section
          aria-label="Planimetria interaktive"
          className={"aura-pop aura-plan-pop" + (large ? " expanded" : "")}
        >
          <header>
            <Layers size={17} />
            <label className="aura-select">
              <select aria-label="Zgjidh katin" value={floor.id} onChange={e => setLevel(e.target.value)}>
                {levels.map(f => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              {levels.length > 1 && <ChevronDown size={15} />}
            </label>
            {automatic && (
              <button
                type="button"
                className="aura-action"
                style={{ width: 50, fontSize: 12, color: "#f5ca6c" }}
                onClick={() => setOriginal(false)}
              >
                Auto
              </button>
            )}
            <button
              type="button"
              className="aura-action"
              aria-label={large ? "Zvogëlo planin" : "Zmadho planin"}
              onClick={() => setLarge(!large)}
            >
              {large ? <Shrink size={16} /> : <Expand size={16} />}
            </button>
            <button type="button" className="aura-action" aria-label="Mbyll planin" onClick={close}>
              <X size={18} />
            </button>
          </header>
          <div className="aura-board-wrap">
            <Suspense fallback={<span role="status">Po hapet plani…</span>}>
              <Board
                expanded={large}
                plan={plan}
                floor={floor}
                scenes={scenes}
                active={active}
                viewer={viewer}
                onSelect={navigate}
              />
            </Suspense>
          </div>
          <footer>
            <MapPin size={16} />
            <label className="aura-select">
              <select
                aria-label="Shko te skena"
                value={current === floor.id ? active : ""}
                onChange={e => {
                  if (e.target.value) navigate(Number(e.target.value));
                }}
              >
                <option disabled value="">
                  Zgjidh një skenë
                </option>
                {scenes.map((s, i) =>
                  plan.pins[s.id]?.floor === floor.id ? (
                    <option key={s.id} value={s.id}>
                      {i + 1} · {s.title}
                    </option>
                  ) : null,
                )}
              </select>
              <ChevronDown size={15} />
            </label>
          </footer>
        </section>
      )}
      {panel === "share" && (
        <section aria-label="Ndaje këtë pamje" className="aura-pop aura-share-pop">
          <header>
            <Share2 size={17} />
            <strong>Ndaje këtë pamje</strong>
            <button type="button" className="aura-action" aria-label="Mbyll linkun" onClick={close}>
              <X size={18} />
            </button>
          </header>
          <div role="status" className="aura-copy-note">
            {notice === "Linku u kopjua" && <Check size={16} />}
            {notice || "Duke kopjuar…"}
          </div>
          {link && (
            <div className="aura-copy-row">
              <input
                ref={input}
                type="text"
                readOnly
                aria-label="Linku i pamjes"
                value={link}
                onFocus={e => e.target.select()}
                onClick={e => e.currentTarget.select()}
              />
              <button type="button" aria-label="Kopjo linkun e pamjes" onClick={() => void copy(link)}>
                <Copy size={16} />
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
