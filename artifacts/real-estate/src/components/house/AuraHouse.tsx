import { validSurface } from "@/lib/house/atlas";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Camera,
  ScanSearch,
  ChevronDown,
  Grid2X2,
  PanelTop,
  LocateFixed,
  DoorOpen,
  Minus,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import { readPlan, type MapScene, type Plan } from "@/lib/auraPlan";
import { supabase } from "@/lib/supabase";
import { houseData, covers, type Depth } from "@/lib/house/geometry";
import { renderHouse } from "@/lib/house/render";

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
export default function AuraHouse(props: Props) {
  const info = props.plan.auto3d;
  if (!info?.enabled || !info.key) return <House {...props} />;
  return <Automatic key={info.key} {...props} />;
}

type AutomaticData = {
  passages?: unknown;
  atlases: Record<string, import("@/lib/house/atlas").Atlas>;
  detail: Record<string, string>;
  partners: Record<string, number>;
  sections: Record<string, number>;
};
function Automatic(props: Props) {
  const { plan, scenes, close } = props;
  const flag = plan.auto3d!;
  const [loaded, setLoaded] = useState<{ plan: Plan } & AutomaticData>();
  const [failed, fail] = useState(false);
  const [retry, again] = useState(0);
  const init = useRef({ flag, plan, scenes });
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const abort = new AbortController();
    const { flag, plan, scenes } = init.current;
    const timer = window.setTimeout(() => {
      abort.abort();
      fail(true);
    }, 20000);
    panel.current?.focus({ preventScroll: true });
    async function load() {
      const route = location.pathname.match(/(?:^|\/)client-tour\/([^/]+)/);
      const token = flag.client && route ? decodeURIComponent(route[1]) : null;
      const { data, error } = await supabase
        .rpc("aura_load_auto3d_v1", {
          p_key: flag.key,
          p_owner: flag.owner,
          p_client: flag.client,
          p_token: token,
        })
        .abortSignal(abort.signal);
      if (abort.signal.aborted) return;
      if (error || data?.v !== 1 || !Array.isArray(data.levels) || !data.pins) throw Error();
      const synthetic = readPlan(
        {
          v: 1,
          rev: plan.rev,
          floors: plan.floors,
          pins: data.pins,
          house: { v: 1, enabled: true, levels: data.levels },
        },
        scenes,
      );
      if (!synthetic) throw Error();
      const h = houseData(synthetic);
      if (!h.levels.some(l => l.rooms.length)) throw Error();
      const atlases: AutomaticData["atlases"] = {},
        detail: Record<string, string> = {},
        partners: Record<string, number> = {},
        sections: Record<string, number> = {};
      for (const l of h.levels)
        for (const r of l.rooms) {
          // Automatic captures contain no external URLs. Only scene IDs
          // from this tour can select a photo or a stereo surface.
          delete r.depth;
          const atlas = data.atlases?.[r.scene];
          if (
            atlas?.v === 1 &&
            [384, 512, 768, 1024, 1280].includes(atlas.size) &&
            typeof atlas.image === "string" &&
            atlas.image.length < 2300001 &&
            Array.isArray(atlas.blocks) &&
            atlas.blocks.length <= 10 &&
            atlas.blocks.every(
              (box: unknown) =>
                Array.isArray(box) &&
                box.length === 5 &&
                box.every(n => Number.isFinite(n) && Math.abs(n) < 520) &&
                box[0] < box[2] &&
                box[1] < box[3] &&
                box[4] > 0 &&
                box[4] < l.height,
            )
          )
            atlases[r.scene] = atlas;
          if (validSurface(atlas, l.height)) atlases[r.scene] = atlas;
          const s = data.detail?.[r.scene];
          if (typeof s === "string" && s.length <= 180000) detail[r.scene] = s;
          const part = data.sections?.[r.scene];
          if (Number.isSafeInteger(part) && part >= 0 && part < 256) sections[r.scene] = part;
          const id = data.partners?.[r.scene];
          if (!Number.isSafeInteger(id) || id === r.scene || !detail[r.scene]) continue;
          const p = synthetic.pins[id];
          if (!p || p.floor !== l.floor || !covers(r.polygon, p.x, p.y)) continue;
          const stereo = data.detail?.[id];
          if (typeof stereo === "string" && stereo && stereo.length <= 180000) {
            detail[id] = stereo;
            partners[r.scene] = id;
          }
        }
      setLoaded({
        passages: data.passages,
        plan: { ...synthetic, house: h },
        atlases,
        detail,
        partners,
        sections,
      });
    }
    void load()
      .catch(() => {
        if (!abort.signal.aborted) fail(true);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [retry]);
  if (loaded) return <House {...props} {...loaded} />;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Dollhouse 3D"
      className="ah-shell"
      ref={panel}
      tabIndex={-1}
    >
      <header>
        <Box size={19} />
        <strong>Dollhouse 3D</strong>
        <button type="button" style={{ marginLeft: "auto" }} aria-label="Mbyll 3D" onClick={close}>
          <X size={20} />
        </button>
      </header>
      <div className="ah-unavailable" role="status">
        {failed ? (
          <div>
            Modeli nuk u hap. Mund të kthehesh te turi.
            <button
              type="button"
              style={{ padding: "0 16px", margin: "16px auto" }}
              onClick={() => {
                fail(false);
                again(n => n + 1);
              }}
            >
              Provo përsëri
            </button>
          </div>
        ) : (
          "Po hapet modeli 3D…"
        )}
      </div>
    </div>
  );
}

export function House({
  atlases,
  plan,
  scenes,
  active,
  close,
  go,
  test,
  editor,
  detail,
  partners,
  sections,
  passages,
}: Props & Partial<AutomaticData>) {
  // Disconnected sweeps do not have a common coordinate system. Keep them
  // navigable as sections of the floor. Do not change the saved 2D plan.
  const levels = useMemo(
    () =>
      houseData(plan).levels.flatMap(l => {
        const groups = new Map<number, typeof l.rooms>();
        for (const r of l.rooms) {
          const key = sections?.[r.scene] ?? 0;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key)!.push(r);
        }
        const name = plan.floors.find(f => f.id === l.floor)?.name ?? "";
        return Array.from(groups.values(), (rooms, i) => ({
          value: groups.size > 1 ? l.floor + "/" + i : l.floor,
          split: groups.size > 1,
          label: groups.size > 1 ? name + " · Pjesa " + (i + 1) : name,
          data: { ...l, rooms },
        }));
      }),
    [plan, sections],
  );
  const here = plan.pins[active];
  const current =
    levels.find(
      l => here && l.data.floor === here.floor && l.data.rooms.some(r => covers(r.polygon, here.x, here.y)),
    )?.value ??
    levels[0]?.value ??
    "";
  const [level, setLevel] = useState(current);
  const visible = useMemo(
    () => levels.filter(l => !level || l.value === level).map(l => l.data),
    [levels, level],
  );
  const [photos, setPhotos] = useState(
    () => editor || !(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData,
  );
  const [inspect, setInspect] = useState(false);
  const [selected, select] = useState<number | null | undefined>();
  const photoCanvas = useRef<HTMLCanvasElement>(null);
  const inspecting = useRef(false);
  // Only legacy atlases lack a registered photo inspector.
  const available = !!detail && photos && visible.some(l => l.rooms.some(r => atlases?.[r.scene]?.v !== 1));
  const [short, setShort] = useState(false);
  const [status, report] = useState("");
  const [failed, setFailed] = useState(false);
  const examining = inspect && available && !failed;
  const host = useRef<HTMLDivElement>(null),
    wrap = useRef<HTMLDivElement>(null);

  const api = useRef<ReturnType<typeof renderHouse> | undefined>(undefined);
  const display = useRef({ photos, short });
  display.current = { photos, short };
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
        detail,
        atlases,
        passages,
        partners,
        photos: display.current.photos,
        test,
        onNavigate: id => callbacks.current.go(id),
        report,
        fail: () => setFailed(true),
      });
      api.current = model;
      model.cutaway(display.current.short);
      return () => {
        model.destroy();
        api.current = undefined;
      };
    } catch {
      setFailed(true);
    }
  }, [visible, active, plan, scenes, failed, options.length, test, detail, partners, atlases, passages]);
  useLayoutEffect(() => {
    api.current?.setPhotos(photos);
  }, [photos]);
  useLayoutEffect(() => {
    const model = api.current;
    inspecting.current = examining;
    select(undefined);
    if (examining && photoCanvas.current) model?.inspect({ canvas: photoCanvas.current, result: select });
    return () => model?.inspect();
  }, [
    examining,
    visible,
    active,
    plan,
    scenes,
    failed,
    options.length,
    test,
    detail,
    partners,
    atlases,
    passages,
  ]);
  useLayoutEffect(() => {
    api.current?.cutaway(short);
  }, [short]);
  useEffect(() => {
    const root = wrap.current;
    if (!root) return;
    const prior = document.activeElement;
    root.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (inspecting.current) setInspect(false);
        else callbacks.current.close();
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
          <select
            aria-label="Kati në 3D"
            value={level}
            onChange={e => {
              setInspect(false);
              setLevel(e.target.value);
            }}
          >
            {levels.length > 1 && !levels.some(l => l.split) && <option value="">Të gjitha katet</option>}
            {levels.map(l => (
              <option key={l.value} value={l.value}>
                {l.label}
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
            <div className="ah-axis">
              <button
                type="button"
                title="Mure të ulëta"
                aria-label="Mure të ulëta"
                aria-pressed={short}
                onClick={() => setShort(v => !v)}
              >
                <PanelTop size={18} />
              </button>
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
            {examining && (
              <>
                <div className="ah-detail" hidden={selected == null}>
                  <canvas ref={photoCanvas} aria-label="Detaj nga panorama 360°" role="img" />
                  <div>
                    <span>Foto 360° · Skena {scenes.findIndex(s => s.id === selected) + 1}</span>
                    <button type="button" aria-label="Mbyll detajet" onClick={() => setInspect(false)}>
                      <X size={18} />
                    </button>
                  </div>
                </div>
                {selected == null && (
                  <span className="ah-info" role="status">
                    {selected === null
                      ? "Fotoja nuk është gati. Provo përsëri ose zgjidh një dhomë tjetër."
                      : "Prek një objekt për ta parë në foton 360°."}
                  </span>
                )}
              </>
            )}
            {status && !examining && (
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
        <DoorOpen size={17} />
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
                {s.title || "Skena " + (i + 1)}
              </option>
            ))}
          </select>
          <ChevronDown size={14} />
        </label>
        <small>
          {examining ? "Prek një objekt · Esc për të dalë" : "Rrotullo me tërheqje · Prek dhomën për të hyrë"}
        </small>
        {usable && available && (
          <button
            className="ah-switch"
            type="button"
            title="Detaje nga fotoja 360°"
            aria-label="Detaje nga fotoja 360°"
            aria-pressed={examining}
            onClick={() => setInspect(v => !v)}
          >
            <ScanSearch size={17} />
            <span>Detaje</span>
          </button>
        )}
        {usable && (
          <button
            type="button"
            className="ah-switch"
            aria-pressed={photos}
            aria-label="Fotot 360°"
            title="Fotot 360°"
            onClick={() => {
              setInspect(false);
              setPhotos(!photos);
            }}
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
            setInspect(false);
            setLevel(current);
            api.current?.reset();
          }}
        >
          <LocateFixed size={17} />
        </button>
      </footer>
    </div>
  );
}
