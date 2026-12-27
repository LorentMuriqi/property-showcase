import { useRef, memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Box,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Compass,
  Crosshair,
  Layers,
  Plus,
  Save,
  Trash2,
} from "lucide-react";
import {
  bearing,
  degrees,
  initialPlan,
  radarOffset,
  readPlan,
  validPlanImage,
  wrap,
  type Floor,
  type MapScene,
  type Plan,
} from "@/lib/auraPlan";
import { saveTourPlan } from "@/lib/auraPlanStore";
import AuraFloorBoard from "@/components/AuraFloorBoard";
import "./auraFloorEditor.css";

type Props = {
  client: boolean;
  owner: string;
  data: unknown;
  legacy?: boolean;
  scenes: MapScene[];
  onSaved(plan: Plan): void;
};
type XY = { x: number; y: number };

// A local invalidation stamp, independent of the saved plan revision.
// Rebuilding a model must not itself trigger a second build.
function autoStamp(scenes: MapScene[], plan: Plan) {
  const source = JSON.stringify([
    4,
    plan.floors.map(f => f.id),
    scenes.map(s => [
      s.id,
      s.imageUrl,
      s.thumbnailUrl,
      plan.pins[s.id]
        ? [plan.pins[s.id].floor, plan.pins[s.id].x, plan.pins[s.id].y, plan.pins[s.id].offset]
        : null,
      (s.hotspots ?? []).map(h => [
        h.toSceneId ?? h.to_scene_id,
        h.yaw,
        (h as { pitch?: number }).pitch,
        (h as { targetYaw?: number }).targetYaw,
      ]),
    ]),
  ]);
  let a = 17,
    b = 23;
  for (let i = 0; i < source.length; i++) {
    a = Math.imul(a, 31) ^ source.charCodeAt(i);
    b = Math.imul(b, 65599) ^ source.charCodeAt(i);
  }
  return (a >>> 0).toString(36) + "-" + (b >>> 0).toString(36);
}
const makeId = () =>
  globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);

export const AuraFloorEditor = memo(function AuraFloorEditor({
  client,
  owner,
  data,
  scenes,
  legacy,
  onSaved,
}: Props) {
  const stored = useMemo(() => (data == null ? initialPlan(scenes) : readPlan(data, scenes)), [scenes, data]);
  const [draft, setDraft] = useState<Plan | null>(null);

  const [open, setOpen] = useState(false);
  const [floorId, setFloorId] = useState("");
  const [sceneId, setSceneId] = useState<number>();
  const [aim, setAim] = useState(false);
  const [ratio, setRatio] = useState<number | null>(null);
  const [checked, setChecked] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [applied, setApplied] = useState(false);
  const plan = draft ?? stored ?? initialPlan(scenes);
  const floor = plan.floors.find(f => f.id === floorId) ?? plan.floors[0];
  const idx = plan.floors.indexOf(floor);
  const scene = scenes.find(s => s.id === sceneId) ?? scenes[0];
  const pin = scene && plan.pins[scene.id];
  const placed = pin?.floor === floor.id;
  const baseYaw = degrees(scene?.initialYaw ?? 0);
  const offset = placed && ratio ? radarOffset(scene, plan, ratio) : null;
  const facing = offset === null ? null : wrap(baseYaw + offset);
  const [image, setImage] = useState(floor.image);
  const invalid = !validPlanImage(floor.image);
  const recordImage = useCallback(
    (value: number | null) => {
      setRatio(value);
      if (!image || value == null) return;
      setChecked(prev => ({ ...prev, [floor.id]: value > 0 ? image : "" }));
    },
    [floor.id, image],
  );
  const markers = scenes.filter(s => plan.pins[s.id]?.floor === floor.id);
  const assigned = scenes.filter(s => plan.pins[s.id]).length;
  const onOther = pin && !placed ? plan.floors.find(f => f.id === pin.floor) : null;
  useEffect(() => {
    // Typing a URL must not produce a request per character.
    if (!floor.image || invalid) {
      setImage("");
      return;
    }
    const t = window.setTimeout(() => setImage(floor.image), 350);
    return () => clearTimeout(t);
  }, [floor.id, floor.image, invalid]);
  useEffect(() => {
    if (!draft) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [!!draft]);

  function edit(next: Plan) {
    if (saving) return;
    setDraft(next);
    setStatus("");
    setApplied(false);
  }
  function selectFloor(id: string) {
    setFloorId(id);
    setAim(false);
    const next = scenes.find(s => plan.pins[s.id]?.floor === id) ?? scenes.find(s => !plan.pins[s.id]);
    if (next) setSceneId(next.id);
  }
  function changeFloor(update: Partial<Floor>) {
    edit({ ...plan, floors: plan.floors.map(f => (f.id === floor.id ? { ...f, ...update } : f)) });
  }
  function reorder(delta: number) {
    const floors = [...plan.floors];
    floors.splice(idx, 1);
    floors.splice(idx + delta, 0, floor);
    setFloorId(floor.id);
    edit({ ...plan, floors });
  }
  function addFloor() {
    const id = makeId();
    let n = plan.floors.length;
    while (plan.floors.some(f => f.name === "Kati " + n)) n++;
    edit({ ...plan, floors: [...plan.floors, { id, name: "Kati " + n, image: "" }] });
    selectFloor(id);
  }
  function removeFloor() {
    if (
      plan.floors.length < 2 ||
      !confirm(
        "Ta heq këtë kat dhe " + markers.length + " pika nga plani? Skenat dhe hotspot-et do të ruhen.",
      )
    )
      return;
    const pins = { ...plan.pins };
    for (const key of Object.keys(pins)) if (pins[key].floor === floor.id) delete pins[key];
    const floors = plan.floors.filter(f => f.id !== floor.id);
    edit({ ...plan, floors, pins });
    selectFloor(floors[0].id);
  }
  function place(id: number, xy: XY) {
    const old = plan.pins[id];
    if (old && old.floor !== floor.id && !confirm("Ta zhvendos këtë skenë në katin “" + floor.name + "”?"))
      return;
    setSceneId(id);
    setAim(false);
    edit({
      ...plan,
      pins: {
        ...plan.pins,
        [id]: { ...xy, floor: floor.id, offset: old?.floor === floor.id ? old.offset : null },
      },
    });
  }
  function unplace() {
    const pins = { ...plan.pins };
    delete pins[scene.id];
    setAim(false);
    edit({ ...plan, pins });
  }
  function calibrate(angle: number | null) {
    if (!placed) return;
    setAim(false);
    edit({
      ...plan,
      pins: { ...plan.pins, [scene.id]: { ...pin, offset: angle === null ? null : wrap(angle - baseYaw) } },
    });
  }
  function pointTo(pt: XY, aspect: number) {
    if (!placed || Math.hypot((pt.x - pin.x) * aspect, pt.y - pin.y) < 0.5) return;
    calibrate(bearing(pin, pt, aspect));
  }
  const names = plan.floors.map(f => f.name.trim().toLowerCase());
  const invalidName = names.some(n => !n) || names.length !== new Set(names).size;
  const badImage = plan.floors.find(f => !validPlanImage(f.image));
  const waiting = floor.image !== image || !ratio;
  const unchecked = plan.floors.find(
    f =>
      f.image &&
      f.image !== checked[f.id] &&
      !stored?.floors.some(old => old.id === f.id && old.image === f.image),
  );
  const error = !stored
    ? "Formati i planit nuk njihet. Ruajtja është ndalur për të mbrojtur të dhënat."
    : legacy
      ? "Ekzekuto 01_Auraks_Faza2.sql në Supabase dhe rifresko faqen për të ruajtur planin."
      : invalidName
        ? "Çdo kat duhet të ketë emër të veçantë."
        : badImage
          ? "Përdor një link HTTPS për figurën e katit “" + badImage.name + "”."
          : ratio === 0
            ? "Figura nuk hapet. Kontrollo linkun ose lëre bosh për plan me pika."
            : unchecked && unchecked.id !== floor.id
              ? "Kontrollo figurën te “" + unchecked.name + "” para ruajtjes."
              : "";
  const [pending, setPending] = useState<"scan" | "write" | null>(null);
  const [note, setNote] = useState("");
  const task = useRef<AbortController | null>(null);
  const lastFailure = useRef("");
  const memo = useRef<import("@/lib/house/autoBuild").Memo>(new Map());
  const resume = useRef(false);
  const auto = stored?.auto3d;
  const enabled = auto ? auto.enabled : stored?.house?.enabled === true;
  const stamp = useMemo(() => (stored ? autoStamp(scenes, stored) : ""), [scenes, stored]);
  const startedStamp = useRef("");
  const latest = useRef(stamp);
  latest.current = stamp;
  useEffect(
    () => () => {
      task.current?.abort();
      task.current = null;
    },
    [],
  );
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    if (!pending || draft) return;
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending, draft]);
  const run = useCallback(
    async (enable: boolean) => {
      if (task.current || saving || draft || legacy || !stored) return;
      const ctl = new AbortController();
      task.current = ctl;
      startedStamp.current = stamp;
      resume.current = enable;
      setPending("scan");
      setNote(enable ? "Po përgatit modelin…" : "Po çaktivizoj Dollhouse…");
      try {
        const { buildAuto } = await import("@/lib/house/autoBuild");
        const next = await buildAuto(
          { memo: memo.current, scenes, client, owner, plan: stored, stamp, enable },
          ctl.signal,
          msg => {
            if (!ctl.signal.aborted) setNote(msg);
          },
          () => {
            if (ctl.signal.aborted || latest.current !== stamp)
              throw new DOMException("Anuluar", "AbortError");
            setPending("write");
            setNote("Po ruhet…");
          },
        );
        if (task.current !== ctl) return;
        lastFailure.current = "";
        resume.current = false;
        onSaved(next);
        setNote("");
      } catch (e) {
        if (task.current !== ctl) return;
        if (!ctl.signal.aborted || latest.current === stamp) resume.current = false;
        lastFailure.current = stamp;
        setNote(
          ctl.signal.aborted ? "Analiza u anulua." : e instanceof Error ? e.message : "Modeli nuk u ruajt.",
        );
      } finally {
        if (task.current === ctl) {
          task.current = null;
          setPending(null);
        }
      }
    },
    [scenes, client, owner, stored, stamp, saving, draft, legacy, onSaved],
  );
  // On a bulk import the parent refreshes the complete scene list. Wait
  // for that list to settle, and never retry a failing build in a loop.
  useEffect(() => {
    if (
      (!resume.current && (!auto?.enabled || auto.stamp === stamp)) ||
      draft ||
      legacy ||
      saving ||
      pending ||
      lastFailure.current === stamp
    )
      return;
    const id = window.setTimeout(() => void run(true), 1200);
    return () => window.clearTimeout(id);
  }, [auto, stamp, draft, legacy, saving, pending, run]);
  useEffect(() => {
    if (pending === "scan" && task.current && startedStamp.current !== stamp) task.current.abort();
  }, [stamp, pending]);
  const caption =
    note ||
    (legacy || !stored
      ? "Kontrollo konfigurimin e planit në Supabase."
      : draft
        ? "Ruaj ose anulo ndryshimet në planin 2D para aktivizimit."
        : !enabled
          ? "Aktivizoje për rindërtim automatik nga panoramat 360°."
          : !auto
            ? "Modeli i mëparshëm është aktiv."
            : !scenes.length
              ? "Aktiv. Rindërtimi nis kur të importosh fotot."
              : auto.stamp !== stamp
                ? "Po pres përditësimin e panoramave…"
                : "Aktiv · " +
                  auto.used +
                  "/" +
                  scenes.length +
                  " panorama · " +
                  auto.rooms +
                  " " +
                  (auto.rooms === 1 ? "dhomë" : "dhoma") +
                  (auto.ai ? " · Thellësi AI në " + auto.ai + "/" + auto.rooms : "") +
                  (auto.stereo ? " · Stereo në " + auto.stereo + "/" + auto.rooms : "") +
                  (auto.unavailable
                    ? " · Nuk u hap modeli AI. Kontrollo skedarët e motorit 3D dhe lidhjen."
                    : "") +
                  (auto.separate
                    ? " · Model i pjesshëm. Hapësirat pa lidhje të sigurt hapen veçmas. Shto pamje të përbashkëta te dyert për t’i lidhur."
                    : "") +
                  (auto.used < scenes.length ? " · Disa pamje nuk kishin kufij të qartë." : ""));
  async function save() {
    if (task.current || saving || !draft || error || waiting || unchecked) return;
    const next = readPlan({ ...draft, rev: makeId() }, scenes);
    if (!next) {
      setStatus("Kontrollo emrat, figurat dhe pikat e kateve.");
      return;
    }
    setSaving(true);
    setStatus("");
    try {
      if (!next.auto3d && next.house?.v === 1) {
        const { houseData } = await import("@/lib/house/geometry");
        const cleaned = houseData(next);
        if (!Array.isArray(next.house.levels) || next.house.levels.some(l => !Array.isArray(l?.rooms))) {
          setStatus("Formati 3D nuk njihet. Ruajtja u ndal për të mbrojtur të dhënat.");
          return;
        }
        const before = next.house.levels.reduce((n, l) => n + l.rooms.length, 0);
        const remaining = cleaned.levels.reduce((n, l) => n + l.rooms.length, 0);
        if (
          remaining < before &&
          !window.confirm(
            "Disa kamera janë hequr ose ndodhen jashtë konturit. Të hiqen edhe " +
              (before - remaining) +
              " konture 3D?",
          )
        )
          return;
        if (!remaining) cleaned.enabled = false;
        next.house = cleaned;
      }
      await saveTourPlan(client, owner, next, draft.rev);
      onSaved(next);
      setDraft(null);
      setApplied(true);
      setAim(false);
      setStatus("Plani u ruajt. Mund ta provosh te Preview i Turit.");
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Plani nuk u ruajt. Provo përsëri.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="glass-panel rounded-2xl aura-editor" aria-label="Plani i katit">
      <div className="ap-head">
        <div>
          <h2 className="font-display text-xl text-primary font-bold">4. Plani i katit</h2>
          <p className="text-muted-foreground">
            {plan.floors.length} {plan.floors.length === 1 ? "kat" : "kate"} · {assigned}/{scenes.length}{" "}
            skena në plan{draft ? " · Pa ruajtur" : ""}
          </p>
        </div>
        <button type="button" className="ap-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Layers size={16} />
          {open ? "Mbyll planin" : "Rregullo planin"}{" "}
          <ChevronDown size={15} style={{ transform: open ? "rotate(180deg)" : "" }} />
        </button>
      </div>
      <div className="ap-auto">
        <Box size={21} aria-hidden="true" />
        <div className="ap-grow">
          <strong>Dollhouse 3D</strong>
          <p role="status" className="text-muted-foreground">
            {caption}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          className="ap-btn"
          aria-label={pending === "scan" ? "Anulo rindërtimin 3D" : "Dollhouse 3D automatik"}
          disabled={!!draft || saving || !stored || legacy || pending === "write"}
          onClick={() => {
            if (pending === "scan") {
              resume.current = false;
              task.current?.abort();
            } else void run(!enabled);
          }}
        >
          {pending === "scan" ? "Anulo" : pending === "write" ? "Po ruhet…" : enabled ? "Aktiv" : "Joaktiv"}
          <span aria-hidden="true" />
        </button>
      </div>
      {open &&
        (!scenes.length ? (
          <p className="ap-notice">Shto një skenë me panoramë për të filluar.</p>
        ) : (
          <fieldset disabled={saving || !!pending || !stored || legacy} className="ap-content">
            <div className="ap-tools">
              <label className="ap-grow">
                Kati
                <select
                  value={floor.id}
                  onChange={e => selectFloor(e.target.value)}
                  aria-label="Kati në editor"
                >
                  {plan.floors.map(f => (
                    <option key={f.id} value={f.id}>
                      {f.name || "Pa emër"}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className="ap-btn" onClick={addFloor}>
                <Plus size={15} />
                Shto kat
              </button>
              <button
                type="button"
                className="ap-btn ap-square"
                disabled={!idx}
                onClick={() => reorder(-1)}
                title="Ngjite katin në listë"
                aria-label="Ngjite katin në listë"
              >
                <ArrowUp size={15} />
              </button>
              <button
                type="button"
                className="ap-btn ap-square"
                disabled={idx === plan.floors.length - 1}
                onClick={() => reorder(1)}
                title="Ule katin në listë"
                aria-label="Ule katin në listë"
              >
                <ArrowDown size={15} />
              </button>
              <button
                type="button"
                className="ap-btn ap-square"
                disabled={plan.floors.length === 1}
                onClick={removeFloor}
                title="Hiq katin"
                aria-label="Hiq katin"
              >
                <Trash2 size={15} />
              </button>
            </div>
            <div className="ap-fields">
              <label>
                Emri i katit
                <input
                  maxLength={60}
                  value={floor.name}
                  onChange={e => changeFloor({ name: e.target.value })}
                />
              </label>
              <label>
                Linku i planimetrisë · opsional
                <input
                  value={floor.image}
                  placeholder="https://…/plani.webp"
                  type="url"
                  maxLength={4096}
                  onChange={e => changeFloor({ image: e.target.value.trim() })}
                />
              </label>
            </div>
            <div className="ap-layout">
              <div className="ap-board-wrap">
                <div className="ap-board" style={{ pointerEvents: saving || waiting ? "none" : undefined }}>
                  {floor.image === image ? (
                    <AuraFloorBoard
                      key={floor.id + "/" + image}
                      plan={plan}
                      floor={{ ...floor, image }}
                      scenes={scenes}
                      active={scene.id}
                      onSelect={setSceneId}
                      editor={{ aim, onPlace: place, onAim: pointTo, onImage: recordImage }}
                    />
                  ) : (
                    <div className="ap-pending">
                      {invalid ? "Kontrollo linkun e figurës." : "Po hapet plani…"}
                    </div>
                  )}
                </div>
                <p className="text-muted-foreground">
                  {aim
                    ? "Prek vendin drejt të cilit shikon kamera në pamjen fillestare të skenës."
                    : "Zgjidh një skenë dhe prek vendin e kamerës në plan. Zvarrit pikën për ta lëvizur."}
                </p>
              </div>
              <div className="ap-options">
                <label>
                  Skena
                  <select
                    aria-label="Skena në plan"
                    value={scene.id}
                    onChange={e => {
                      setSceneId(Number(e.target.value));
                      setAim(false);
                    }}
                  >
                    {scenes.map((s, i) => (
                      <option key={s.id} value={s.id}>
                        {i + 1} · {s.title} —{" "}
                        {plan.floors.find(f => f.id === plan.pins[s.id]?.floor)?.name ?? "Pa pikë"}
                      </option>
                    ))}
                  </select>
                </label>
                {placed ? (
                  <>
                    <div className="ap-tools">
                      {(["x", "y"] as const).map(axis => (
                        <label key={axis} className="ap-grow">
                          {axis.toUpperCase()} (%)
                          <input
                            type="number"
                            value={pin[axis]}
                            min={0}
                            max={100}
                            step={0.1}
                            onChange={e => {
                              const n = e.currentTarget.valueAsNumber;
                              if (Number.isFinite(n) && n >= 0 && n <= 100)
                                place(scene.id, { x: pin.x, y: pin.y, [axis]: n });
                            }}
                          />
                        </label>
                      ))}
                    </div>
                    <div className="ap-bearing">
                      <Compass size={16} /> Drejtimi fillestar
                      <b>{facing === null ? "—" : (Math.round(facing) % 360) + "°"}</b>
                    </div>
                    <p className="text-muted-foreground">
                      {pin.offset !== null
                        ? "Kalibruar me dorë."
                        : facing === null
                          ? "Mungon referenca e drejtimit. Caktoje që të shfaqet radari."
                          : "Vlerësuar nga hotspot-et e këtij kati."}{" "}
                      0° lart · 90° djathtas.
                    </p>
                    <input
                      type="range"
                      min={0}
                      max={359}
                      step={1}
                      aria-label="Drejtimi fillestar në gradë"
                      value={Math.round(facing ?? 0) % 360}
                      onChange={e => calibrate(Number(e.target.value))}
                    />
                    <button
                      type="button"
                      className={"ap-btn" + (aim ? " ap-gold" : "")}
                      aria-pressed={aim}
                      onClick={() => setAim(!aim)}
                    >
                      <Crosshair size={16} />
                      {aim ? "Anulo drejtimin" : "Trego drejtimin në plan"}
                    </button>
                    <div className="ap-tools">
                      <button
                        type="button"
                        className="ap-btn"
                        disabled={pin.offset === null}
                        onClick={() => calibrate(null)}
                      >
                        Automatik
                      </button>
                      <button type="button" className="ap-btn" onClick={unplace}>
                        Hiq pikën
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="text-muted-foreground">
                      {onOther
                        ? "Kjo skenë ndodhet te “" + onOther.name + "”. Prek planin për ta zhvendosur këtu."
                        : "Kjo skenë ende nuk ka pikë në plan."}
                    </p>
                    <button
                      type="button"
                      className="ap-btn"
                      disabled={waiting}
                      onClick={() => place(scene.id, { x: 50, y: 50 })}
                    >
                      Vendose në qendër
                    </button>
                  </>
                )}
              </div>
            </div>
            <div className="ap-save">
              <button
                type="button"
                className="ap-btn"
                disabled={!draft || saving}
                onClick={() => {
                  setDraft(null);
                  setAim(false);
                  setApplied(false);
                  setStatus("");
                }}
              >
                Anulo ndryshimet
              </button>
              <button
                type="button"
                className="ap-btn ap-gold"
                onClick={() => void save()}
                disabled={!draft || saving || !!error || waiting || !!unchecked}
              >
                {applied ? <Check size={16} /> : <Save size={16} />}
                {saving ? "Po ruhet…" : "Ruaj planin"}
              </button>
            </div>
          </fieldset>
        ))}
      {open && (error || status) && (
        <p className="ap-notice" role="status">
          {error || status}
        </p>
      )}
    </section>
  );
});
