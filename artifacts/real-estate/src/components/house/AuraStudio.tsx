import { createPortal } from "react-dom";
import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Check, CornerUpLeft, MousePointer2, Ruler, Scan, Trash2 } from "lucide-react";
import type { MapScene, Floor, Plan } from "@/lib/auraPlan";
import {
  area,
  blankLevel,
  clamp,
  covers,
  houseData,
  overlaps,
  validPolygon,
  validLevel,
  type XY,
  type Room,
  type Level,
  type Depth,
} from "@/lib/house/geometry";
import { suggest } from "@/lib/house/trace";
import HouseLoader from "./AuraHouseLoader";
import TracePanorama from "./TracePanorama";
import DepthTools from "./DepthTools";
import "./studio.css";

type Props = {
  scenes: MapScene[];
  plan: Plan;
  floor: Floor;
  scene: MapScene;
  ratio: number;
  change: (plan: Plan) => void;
  select: (id: number) => void;
};
type Tool = "rect" | "free" | "scale";
const points = (v: XY[]) => v.map(q => q.join(",")).join(" ");
const rect = (p: XY[]): XY[] => (p.length !== 2 ? p : [p[0], [p[1][0], p[0][1]], p[1], [p[0][0], p[1][1]]]);
const round = (v: number) => Math.round(v * 100) / 100;

export default function AuraStudio({ scenes, plan, floor, scene, ratio, change, select }: Props) {
  const house = useMemo(() => houseData(plan), [plan]);
  const level = house.levels.find(l => l.floor === floor.id) ?? blankLevel(floor, ratio);
  const [preview, launch] = useState<{ id: number; data: Depth } | true>();
  const [hint, setHint] = useState("");
  const [loading, wait] = useState(false);
  const task = useRef<AbortController | undefined>(undefined);
  const [mode, tool] = useState<Tool>("rect");
  const [path, set] = useState<XY[]>([]);
  const [known, distance] = useState("3");
  const drag = useRef<number | undefined>(undefined);

  const pin = plan.pins[scene.id],
    placed = pin?.floor === level.floor;
  const room = level.rooms.find(r => r.scene === scene.id);
  const related = placed && level.rooms.find(r => r.scene !== scene.id && covers(r.polygon, pin.x, pin.y));
  const total = house.levels.reduce((n, l) => n + l.rooms.length, 0);
  const mismatch = Math.abs(ratio - level.aspect) > Math.max(0.002, 0.002 * ratio);
  const chosen = mode === "rect" ? rect(path) : path;
  const available = scenes.filter(s => plan.pins[s.id]?.floor === floor.id);
  useEffect(() => () => task.current?.abort(), []);
  function setModel(next: typeof house) {
    // Keep orphaned outlines until the final save can request confirmation.
    const levels = next.levels.slice();
    for (const source of plan.house?.levels ?? []) {
      if (!Array.isArray(source?.rooms)) continue;
      const stale = source.rooms.filter(
        r => r && !house.levels.some(l => l.floor === source.floor && l.rooms.some(a => a.scene === r.scene)),
      );
      if (!stale.length) continue;
      const match = levels.findIndex(f => f.floor === source.floor);
      if (match === -1) levels.push({ ...source, rooms: stale });
      else {
        const copy = levels[match];
        levels[match] = {
          ...copy,
          rooms: [...copy.rooms, ...stale.filter(r => !copy.rooms.some(a => a.scene === r.scene))],
        };
      }
    }
    change({ ...plan, house: { ...next, levels } });
  }
  function update(l: Level) {
    const next = { ...house, levels: [...house.levels.filter(f => f.floor !== floor.id), l] };
    if (!next.levels.some(f => f.rooms.length)) next.enabled = false;
    setModel(next);
  }
  function apply(rooms: Room[]) {
    update({ ...level, rooms });
    set([]);
    setHint("");
  }
  function patch(k: "width" | "height" | "eye", n: number) {
    const l = { ...level, [k]: n };
    if (!validLevel(l)) {
      setHint("Kontrollo përmasat. Kamera duhet të jetë së paku 10 cm poshtë tavanit.");
      return;
    }
    update(l);
    setHint("");
  }
  function start(t: Tool) {
    task.current?.abort();
    wait(false);
    tool(t);
    set([]);
    setHint("");
  }
  const problem = !placed
    ? "Zgjidh një skenë të vendosur në këtë kat."
    : !validPolygon(chosen)
      ? "Shëno qoshet sipas radhës, pa ndërprerë vijat."
      : !covers(chosen, pin.x, pin.y)
        ? "Pika e kamerës duhet të jetë brenda konturit."
        : level.rooms.some(r => r.scene !== scene.id && overlaps(chosen, r.polygon))
          ? "Konturi mbivendoset me një dhomë tjetër. Përshtat kufijtë."
          : "";
  function accept() {
    if (mode === "scale") {
      if (path.length !== 2) return;
      const rel = Math.hypot(path[1][0] - path[0][0], (path[1][1] - path[0][1]) / level.aspect) / 100;
      const n = round(Number(known) / rel);
      if (!Number.isFinite(n) || n < 1 || n > 500 || rel < 0.001) {
        setHint("Segmenti ose gjatësia nuk është e vlefshme.");
        return;
      }
      patch("width", n);
      start("rect");
      setHint("Shkalla u kalibrua. Gjerësia e plotë e figurës është " + n + " m.");
      return;
    }
    if (problem) {
      setHint(problem);
      return;
    }
    const polygon = area(chosen) > 0 ? chosen : chosen.slice().reverse();
    apply([...level.rooms.filter(r => r.scene !== scene.id), { ...room, scene: scene.id, polygon }]);
    setHint("Konturi u shtua në projekt. Provoje para se të ruash planin.");
  }
  async function detect() {
    if (!pin || !floor.image) return;
    start("rect");
    const ctl = new AbortController();
    task.current = ctl;
    wait(true);
    try {
      const p = await suggest(floor.image, pin, ctl.signal);
      if (ctl.signal.aborted) return;
      set([p[0], p[2]]);
      setHint("Ky është sugjerim. Kontrollo dy qoshet e arta dhe zvarriti për korrigjim.");
    } catch {
      if (!ctl.signal.aborted) setHint("Nuk u lexuan muret. Kontrollo CORS ose shënoji me dorë.");
    } finally {
      if (!ctl.signal.aborted) wait(false);
    }
  }
  function xy(e: React.PointerEvent<HTMLDivElement>): XY {
    const b = e.currentTarget.getBoundingClientRect();
    let x = clamp(((e.clientX - b.left) * 100) / b.width, 0, 100),
      y = clamp(((e.clientY - b.top) * 100) / b.height, 0, 100);
    if (mode !== "scale" && !e.altKey) {
      let dx = 0.75,
        dy = 0.75;
      const fromX = x,
        fromY = y;
      for (const r of level.rooms)
        for (const [u, v] of r.polygon) {
          if (Math.abs(fromX - u) < dx) {
            x = u;
            dx = Math.abs(fromX - u);
          }
          if (Math.abs(fromY - v) < dy) {
            y = v;
            dy = Math.abs(fromY - v);
          }
        }
    }
    return [round(x), round(y)];
  }
  const info =
    mode === "scale"
      ? "Kliko dy skajet e një muri me gjatësi të njohur."
      : mode === "rect"
        ? "Shëno dy qoshe diagonale të dhomës rreth pikës së artë."
        : "Shëno qoshet njëra pas tjetrës. Konturi mbyllet kur e pranon.";
  const wrongVersion = !!plan.house && (plan.house.v !== 1 || !Array.isArray(plan.house.levels));
  if (wrongVersion) return <p role="status">Ky model është i një versioni tjetër. Të dhënat e tij ruhen.</p>;
  return (
    <section className="as-studio" aria-label="Studio 3D">
      <div className="as-top">
        <div>
          <h3>
            <Box size={19} />
            Dollhouse 3D
          </h3>
          <p>
            {floor.name} · {level.rooms.length} dhoma në këtë kat · {total} gjithsej
          </p>
        </div>
        <div className="as-row">
          <button type="button" className="ap-btn" disabled={!total} onClick={() => launch(true)}>
            Shiko në 3D
          </button>
          <button
            type="button"
            className={"ap-btn " + (house.enabled ? "ap-gold" : "")}
            aria-pressed={house.enabled}
            disabled={!total && !house.enabled}
            onClick={() => setModel({ ...house, enabled: !house.enabled })}
          >
            {house.enabled ? (
              <>
                <Check size={15} />
                3D aktiv për vizitorët
              </>
            ) : (
              "Aktivizo 3D për vizitorët"
            )}
          </button>
        </div>
      </div>
      <p>
        Plani dhe modeli ruhen së bashku me “Ruaj planin”. Fillo me shkallën, pastaj shëno konturin e çdo
        dhome vetëm një herë.
      </p>
      {mismatch && (
        <div className="as-note">
          Përmasat e figurës kanë ndryshuar. Rishiko konturet dhe shkallën.{" "}
          <button type="button" className="ap-btn" onClick={() => update({ ...level, aspect: ratio })}>
            Përshtat raportin
          </button>
        </div>
      )}
      <div className="as-row as-metrics">
        {(["width", "height", "eye"] as const).map((key, i) => (
          <label className="ap-grow" key={key + String(level[key])}>
            {["Gjerësia e figurës (m)", "Lartësia e dhomave (m)", "Kamera mbi dysheme (m)"][i]}
            <input
              type="number"
              min={[1, 1.5, 0.2][i]}
              max={[500, 25, 5][i]}
              step=".01"
              defaultValue={level[key]}
              onKeyDown={e => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              onBlur={e => {
                const value = e.currentTarget.valueAsNumber;
                if (value !== level[key]) {
                  if (!validLevel({ ...level, [key]: value })) e.currentTarget.value = String(level[key]);
                  patch(key, value);
                }
              }}
            />
          </label>
        ))}
        <button
          type="button"
          className="ap-btn"
          aria-pressed={mode === "scale"}
          onClick={() => start("scale")}
        >
          <Ruler size={15} />
          Mat shkallën
        </button>
      </div>
      {placed && (
        <TracePanorama
          level={level}
          plan={plan}
          scene={scene}
          accept={p => {
            start("free");
            set(p);
            setHint("Konturi u projektua nga fotografia. Kontrollo qoshet dhe kliko butonin e pranimit.");
          }}
        />
      )}
      <div className="as-work">
        <div className="as-desk">
          <div
            className="as-map"
            style={{ aspectRatio: String(ratio), width: "min(100%, " + Math.round(ratio * 550) + "px)" }}
            onPointerDown={e => {
              if (!e.isPrimary || e.button !== 0 || loading || (!placed && mode !== "scale")) return;
              const pt = xy(e);
              setHint("");
              const b = e.currentTarget.getBoundingClientRect();
              const close = path.findIndex(
                p => Math.hypot(((p[0] - pt[0]) * b.width) / 100, ((p[1] - pt[1]) * b.height) / 100) < 12,
              );
              const next = close >= 0 ? close : mode !== "free" && path.length >= 2 ? 0 : path.length;
              if (next >= 48) return;
              drag.current = next;
              e.currentTarget.setPointerCapture(e.pointerId);
              if (close < 0) set(next === 0 ? [pt] : [...path, pt]);
            }}
            onPointerMove={e => {
              const i = drag.current;
              if (i == null || !e.isPrimary || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const v = xy(e);
              set(p => p.map((c, k) => (i === k ? v : c)));
            }}
            onLostPointerCapture={() => (drag.current = undefined)}
            onPointerUp={() => (drag.current = undefined)}
          >
            {floor.image && (
              <img src={floor.image} alt="Konturet mbi plan" referrerPolicy="no-referrer" draggable={false} />
            )}
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              {level.rooms.map(r => (
                <polygon
                  key={r.scene}
                  points={points(r.polygon)}
                  className={r.scene === scene.id ? "current" : ""}
                />
              ))}
              {mode !== "scale" && chosen.length >= 3 ? (
                <polygon points={points(chosen)} className="drawing" />
              ) : (
                <polyline points={points(chosen)} />
              )}
            </svg>
            {available.map(s => {
              const p = plan.pins[s.id];
              return (
                <span
                  className={"as-position" + (s.id === scene.id ? " chosen" : "")}
                  key={s.id}
                  style={{ left: p.x + "%", top: p.y + "%" }}
                >
                  {scenes.indexOf(s) + 1}
                </span>
              );
            })}
            {path.map(([x, y], i) => (
              <i key={i} style={{ left: x + "%", top: y + "%" }} />
            ))}
          </div>
        </div>
        <div className="as-side">
          <label>
            Skena për rindërtim
            <select
              aria-label="Skena për rindërtim"
              value={placed ? scene.id : ""}
              onChange={e => select(Number(e.target.value))}
            >
              {!placed && (
                <option value="" disabled>
                  Zgjidh skenën
                </option>
              )}
              {available.map(s => (
                <option key={s.id} value={s.id}>
                  {scenes.indexOf(s) + 1} · {s.title}
                  {level.rooms.some(r => r.scene === s.id) ? " ✓" : ""}
                </option>
              ))}
            </select>
          </label>
          {!placed && <p className="as-warn">Së pari vendos kamerën në planin e katit sipër.</p>}
          {related && (
            <p className="as-note">
              Kjo kamerë është brenda dhomës “{scenes.find(s => s.id === related.scene)?.title}”. Për stereo
              zgjidh skenën e asaj dhome.
            </p>
          )}
          <div className="as-row">
            <button
              type="button"
              className="ap-btn"
              onClick={() => start("rect")}
              aria-pressed={mode === "rect"}
            >
              Dy qoshe
            </button>
            <button
              type="button"
              className="ap-btn"
              onClick={() => start("free")}
              aria-pressed={mode === "free"}
            >
              Kontur i lirë
            </button>
            {!!floor.image && (
              <button type="button" className="ap-btn" onClick={detect} disabled={loading || !placed}>
                <Scan size={15} />
                {loading ? "Duke kërkuar…" : "Sugjero muret"}
              </button>
            )}
          </div>
          <p>
            <MousePointer2 size={14} />
            {info} Zvarrit pikat për korrigjim.
          </p>
          {!!path.length && (
            <details className="as-coords">
              <summary>Koordinatat e pikave (%)</summary>
              <p>X matet nga e majta, Y nga lart. Të dyja janë në përqindje të figurës.</p>
              {path.map((point, i) => (
                <div className="as-coordinate" key={i}>
                  <b>{i + 1}</b>
                  {([0, 1] as const).map(axis => (
                    <label key={axis + "-" + point[axis]}>
                      {axis === 0 ? "X" : "Y"}
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step=".01"
                        defaultValue={point[axis]}
                        aria-label={"Pika " + (i + 1) + (axis === 0 ? " X" : " Y")}
                        onKeyDown={e => {
                          if (e.key === "Enter") e.currentTarget.blur();
                        }}
                        onBlur={e => {
                          const value = e.currentTarget.valueAsNumber;
                          if (!Number.isFinite(value) || value < 0 || value > 100) {
                            e.currentTarget.value = String(point[axis]);
                            return;
                          }
                          const edited: XY = [...point];
                          edited[axis] = round(value);
                          set(prev => prev.map((pt, j) => (j === i ? edited : pt)));
                          setHint("");
                        }}
                      />
                    </label>
                  ))}
                </div>
              ))}
            </details>
          )}
          {mode === "scale" ? (
            <label>
              Gjatësia reale e murit (m)
              <input
                type="number"
                min=".1"
                step=".01"
                value={known}
                onChange={e => distance(e.target.value)}
              />
            </label>
          ) : (
            chosen.length >= 3 && (
              <p className={problem ? "as-warn" : "as-note"}>
                {problem ||
                  "Sipërfaqja e konturit ≈ " +
                    ((Math.abs(area(chosen)) * level.width ** 2) / (10000 * level.aspect)).toFixed(1) +
                    " m²"}
              </p>
            )
          )}
          <div className="as-row">
            <button
              type="button"
              className="ap-btn"
              title="Kthe hapin"
              aria-label="Kthe hapin"
              disabled={!path.length}
              onClick={() => {
                set(path.slice(0, -1));
                setHint("");
              }}
            >
              <CornerUpLeft size={15} />
            </button>
            <button
              type="button"
              className="ap-btn ap-gold"
              disabled={loading || (mode === "scale" ? path.length !== 2 : !!problem)}
              onClick={accept}
            >
              {mode === "scale" ? "Cakto shkallën" : room ? "Përditëso konturin" : "Prano konturin"}
            </button>
          </div>
          {room && (
            <div className="as-row">
              <button
                type="button"
                className="ap-btn"
                onClick={() => {
                  start("free");
                  set(room.polygon);
                }}
              >
                Redakto qoshet
              </button>
              <button
                type="button"
                className="ap-btn"
                onClick={() => {
                  if (window.confirm("Ta heqësh vetëm dhomën 3D dhe lidhjen e thellësisë? Skena 360° ruhet."))
                    apply(level.rooms.filter(r => r !== room));
                }}
              >
                <Trash2 size={14} />
                Hiq dhomën
              </button>
            </div>
          )}
          {hint && (
            <p className="as-note" role="status">
              {hint}
            </p>
          )}
        </div>
      </div>
      {room && (
        <DepthTools
          key={JSON.stringify([room, level.width, level.eye, level.height, level.aspect, plan.pins])}
          plan={plan}
          level={level}
          room={room}
          scene={scene}
          scenes={scenes}
          test={data => launch({ id: scene.id, data })}
          setDepth={d => {
            apply(level.rooms.map(r => (r === room ? { ...r, depth: d || undefined } : r)));
            setHint(
              d
                ? "Harta u lidh. Kliko “Ruaj planin”."
                : "Harta u shkëput nga dhoma. Ruaj planin për ta konfirmuar.",
            );
          }}
        />
      )}
      {preview &&
        createPortal(
          <div className="as-preview">
            <HouseLoader
              plan={plan}
              scenes={scenes}
              active={scene.id}
              editor
              test={preview === true ? undefined : preview}
              close={() => launch(undefined)}
              go={id => {
                launch(undefined);
                select(id);
              }}
            />
          </div>,
          document.body,
        )}
    </section>
  );
}
