import { lazy, Suspense, useRef, memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Box,
  Map as MapIcon,
  RefreshCw,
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
import { createPortal } from "react-dom";
import { saveTourPlan } from "@/lib/auraPlanStore";
import { RoomGroups, cleanRoomSets } from "./RoomGroups";
import AuraFloorBoard from "@/components/AuraFloorBoard";
import ModelPreview from "../house/AuraHouseLoader";
import "./auraFloorEditor.css";

const AutoPreview = lazy(() =>
  import("../AutoPlan").catch(() => ({ default: () => <p>Plani nuk u hap. Rifresko faqen.</p> })),
);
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
function autoStamp(scenes: MapScene[], plan: Plan, sets: number[][], prior = false) {
  const source = JSON.stringify([
    prior ? "r2.1" : 5,
    // Keep existing projects untouched until a rebuild, a scene update,
    // or explicit confirmation of a group.
    ...(sets.length ? [sets] : []),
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
  const [preview3D, showModel] = useState(false);
  const [preview, showPreview] = useState(false);
  type Choice = {
    roomSets?: number[][];
    flat: boolean;
    volume: boolean;
    force?: boolean;
    photoOnly?: boolean;
  };
  const [intent, setIntent] = useState<Choice>();
  const [retry, setRetry] = useState<Choice>();
  const [progress, track] = useState({ flat: 0, volume: 0 });
  const task = useRef<AbortController | null>(null);
  const halted = useRef("");
  const memo = useRef<import("@/lib/house/autoBuild").Memo>(new Map());
  const resume = useRef<Choice | null>(null);
  const auto = stored?.auto3d,
    sheet = auto?.sheet;
  const volume = !!auto?.enabled;
  const built = auto?.build;
  const savedTime =
    built?.v === 1 && Number.isSafeInteger(built.at) && built.at > 0 && built.at < 8640000000000000
      ? new Date(built.at).toLocaleString("sq-AL", {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
      : "";
  const fromPhotos = built?.v === 1 && built.photoOnly === true;
  const method = auto?.calibrated
    ? "Kalibrim nga tour.json"
    : built?.backend === "gpu"
      ? "Krahasimi i fotove me GPU lokale"
      : built?.backend === "cpu"
        ? "Krahasimi i fotove me CPU"
        : built?.backend === "fallback"
          ? "Krahasimi kaloi nga GPU në CPU"
          : "Nuk u përdor krahasimi me GPU";
  const oldHouse = (!auto || auto.legacyHouse) && stored?.house?.enabled === true;
  // On an existing automatic tour add a map only when it has no manual
  // drawing or pins. Retain a deliberate switch-off across subsequent imports.
  const flat =
    sheet?.enabled ??
    (volume && !stored?.floors.some(f => f.image) && !Object.keys(stored?.pins ?? {}).length);
  const groups = useMemo(
    () => (stored ? cleanRoomSets(stored, scenes, stored.auto3d?.roomSets) : []),
    [stored, scenes],
  );
  const stamp = useMemo(() => (stored ? autoStamp(scenes, stored, groups) : ""), [scenes, stored, groups]);
  // Keep an already published atlas readable until the owner requests a
  // rebuild. Opening the editor must never replace a model or the 2D plan.
  const prior = useMemo(
    () => (stored && auto?.r2 ? autoStamp(scenes, stored, groups, true) : null),
    [stored, auto, scenes, groups],
  );
  const started = useRef("");
  const latest = useRef(stamp);
  latest.current = stamp;
  const staleMap = !!(
    flat &&
    ((sheet?.stamp !== stamp && sheet?.stamp !== prior) || (!!scenes.length && !sheet.data))
  );
  const staleModel =
    volume && ((auto?.stamp !== stamp && auto?.stamp !== prior) || (!!scenes.length && !auto?.key));
  const blocked = !!draft || saving || !stored || !!legacy;
  useEffect(
    () => () => {
      task.current?.abort();
      task.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!pending || draft) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending, draft]);
  const run = useCallback(
    async (choice: Choice) => {
      if (task.current || saving || draft || legacy || !stored) return;
      const ctl = new AbortController();
      task.current = ctl;
      started.current = stamp;
      resume.current = choice;
      setRetry(undefined);
      setIntent(choice);
      track({ flat: 0, volume: 0 });
      setPending("scan");
      setNote(
        scenes.length && (choice.flat || choice.volume)
          ? "Po përgatis panoramat…"
          : "Po përditësoj cilësimet…",
      );
      try {
        const { buildAuto } = await import("@/lib/house/autoBuild");
        const sets = choice.roomSets ? cleanRoomSets(stored, scenes, choice.roomSets) : groups;
        const reuseSaved =
          !choice.force &&
          !choice.roomSets &&
          prior &&
          stored.auto3d?.stamp === prior &&
          stored.auto3d.key &&
          !stored.auto3d.unavailable &&
          (!choice.flat || (!!stored.auto3d.sheet?.data && stored.auto3d.sheet.stamp === prior));
        const next = await buildAuto(
          {
            memo: memo.current,
            scenes,
            client,
            owner,
            plan: stored,
            stamp: reuseSaved && prior ? prior : autoStamp(scenes, stored, sets),
            roomSets: sets,
            enable: choice.volume,
            map: choice.flat,
            force: choice.force,
            photoOnly: choice.photoOnly,
            progress: v => {
              if (task.current !== ctl || ctl.signal.aborted) return;
              track(prev => ({
                flat: Math.max(prev.flat, v.flat),
                volume: Math.max(prev.volume, v.volume),
              }));
            },
          },
          ctl.signal,
          msg => {
            if (!ctl.signal.aborted && task.current === ctl) setNote(msg);
          },
          () => {
            if (ctl.signal.aborted || latest.current !== stamp)
              throw new DOMException("Anuluar", "AbortError");
            setPending("write");
            setNote("Po ruaj ndryshimet…");
          },
        );
        if (task.current !== ctl) return;
        halted.current = "";
        resume.current = null;
        onSaved(next);
        if (!choice.flat) showPreview(false);
        const changed = choice.volume && next.auto3d?.key && next.auto3d.key !== stored.auto3d?.key;
        setNote(changed ? "Modeli i ri 3D u ruajt. Hape te “Shiko 3D”." : "");
      } catch (e) {
        if (task.current !== ctl) return;
        if (!ctl.signal.aborted || latest.current === stamp) {
          resume.current = null;
          halted.current = stamp;
          setRetry(choice);
          setNote(
            ctl.signal.aborted
              ? "Analiza u anulua."
              : e instanceof Error
                ? e.message
                : "Ndryshimet nuk u ruajtën.",
          );
        }
      } finally {
        if (task.current === ctl) {
          task.current = null;
          setPending(null);
          setIntent(undefined);
        }
      }
    },
    [scenes, client, owner, stored, stamp, prior, saving, draft, legacy, onSaved, groups],
  );
  useEffect(() => {
    if (blocked || pending || halted.current === stamp || (!resume.current && !staleMap && !staleModel))
      return;
    const timer = window.setTimeout(() => void run(resume.current ?? { flat, volume }), 1200);
    return () => window.clearTimeout(timer);
  }, [flat, volume, stamp, blocked, pending, staleMap, staleModel, run]);
  useEffect(() => {
    if (pending === "scan" && started.current !== stamp) task.current?.abort();
    if (!pending && halted.current && halted.current !== stamp) {
      halted.current = "";
      setNote("");
      setRetry(undefined);
    }
  }, [stamp, pending]);
  const enabledFlat = !!sheet?.enabled;
  const locked = blocked || !!pending;
  const partial = (gaps: number) => (gaps ? " · Pjesë pa lidhje. Shto panorama te kalimet." : "");
  const label = (n: number) => n + (n === 1 ? " dhomë" : " dhoma");
  const idle = "Nis automatikisht kur të importosh fotot.";
  const rows = [
    {
      id: "flat" as const,
      icon: MapIcon,
      name: "Plani 2D",
      button: "Plani 2D automatik",
      enabled: enabledFlat,
      status: !enabledFlat
        ? "Vizato dhomat dhe pozicionet e kamerave nga fotot 360°."
        : !scenes.length
          ? idle
          : staleMap
            ? "Po pres panoramat e përditësuara…"
            : sheet.used + "/" + scenes.length + " panorama · " + label(sheet.rooms) + partial(sheet.parts),
      ready: !!(sheet?.data && !staleMap),
      change: () => run({ flat: !enabledFlat, volume }),
    },
    {
      id: "volume" as const,
      icon: Box,
      name: "Dollhouse 3D",
      button: "Dollhouse 3D automatik",
      enabled: volume,
      status: !volume
        ? oldHouse
          ? "Modeli manual është aktiv."
          : "Rindërto hapësirat dhe thellësinë nga të njëjtat foto."
        : !scenes.length
          ? idle
          : staleModel
            ? "Po pres panoramat e përditësuara…"
            : auto!.used +
              "/" +
              scenes.length +
              " panorama · " +
              label(auto!.rooms) +
              (auto!.calibrated && !savedTime ? " · Kalibrim nga tour.json" : "") +
              (auto!.ai ? " · Thellësi AI në " + auto!.ai + "/" + auto!.rooms : "") +
              (auto!.stereo ? " · Stereo në " + auto!.stereo + "/" + auto!.rooms : "") +
              partial(auto!.separate),
      ready: !!(auto?.key && !staleModel),
      change: () => run({ flat: enabledFlat, volume: !volume }),
    },
  ];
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
      if ((!next.auto3d || next.auto3d.legacyHouse) && next.house?.v === 1) {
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
            {plan.floors.length} {plan.floors.length === 1 ? "kat" : "kate"} ·{" "}
            {enabledFlat && !staleMap && !draft
              ? sheet.used + "/" + scenes.length + " panorama në planin 2D"
              : assigned + "/" + scenes.length + " skena në planin manual"}
            {draft ? " · Pa ruajtur" : ""}
          </p>
        </div>
        <button type="button" className="ap-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Layers size={16} />
          {open ? "Mbyll planin" : "Rregullo planin"}{" "}
          <ChevronDown size={15} style={{ transform: open ? "rotate(180deg)" : "" }} />
        </button>
      </div>
      <div className="ap-auto">
        <div className="ap-sources">
          {rows.map(({ id, name, button, enabled: live, status, icon: Icon, change, ready }) => {
            const building =
              !!pending &&
              !!intent?.[id] &&
              !!scenes.length &&
              (intent.force || intent.roomSets !== undefined || !ready || !live);
            const interrupted =
              !pending &&
              !!retry?.[id] &&
              !!scenes.length &&
              (retry.force || retry.roomSets !== undefined || !ready || !live);
            const pct = building || interrupted ? Math.min(99, progress[id]) : live && ready ? 100 : null;
            const progressText = interrupted
              ? "Pa ruajtur"
              : pct === 100
                ? "Përfunduar"
                : "Mbeten " + (100 - (pct ?? 0)) + "%";
            return (
              <div
                key={id}
                className={
                  "ap-source" + (live || building ? " selected" : "") + (interrupted ? " interrupted" : "")
                }
              >
                <div className="ap-setting">
                  <span className="ap-symbol">
                    <Icon size={19} aria-hidden="true" />
                  </span>
                  <strong>{name}</strong>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={live}
                    aria-label={button}
                    className="ap-btn"
                    disabled={locked}
                    onClick={() => void change()}
                  >
                    {building ? "Në punë" : live ? "Aktiv" : "Joaktiv"}
                    <span aria-hidden="true" />
                  </button>
                </div>
                {pct != null && (
                  <div className="ap-measure">
                    <div className="ap-numbers">
                      <b>{pct}%</b>
                      <span>{progressText}</span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label={name}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                      aria-valuetext={pct + "% · " + progressText}
                      className="ap-meter"
                    >
                      <i style={{ width: pct + "%" }} />
                    </div>
                  </div>
                )}
                <p className="text-muted-foreground">
                  {interrupted
                    ? live && ready
                      ? "Versioni i mëparshëm mbetet aktiv."
                      : "Krijimi nuk përfundoi."
                    : building
                      ? pending === "write"
                        ? "Në pritje të konfirmimit…"
                        : id === "flat" && pct != null && pct >= 97
                          ? "Konturet janë gati. Në pritje të ruajtjes."
                          : id === "volume" && pct != null && pct >= 74
                            ? "Po ndërtoj sipërfaqet 3D…"
                            : "Po analizoj panoramat…"
                      : status}
                </p>
                {id === "volume" && live && ready && !building && (
                  <div
                    style={{
                      fontSize: 12,
                      lineHeight: 1.55,
                      borderTop: "1px solid #af945438",
                      paddingTop: 8,
                      marginTop: 9,
                    }}
                  >
                    {savedTime ? (
                      <>
                        <strong>Modeli u ruajt më {savedTime}</strong>
                        <div>{method}</div>
                        {Number.isSafeInteger(built?.meshRooms) &&
                          !!built?.meshRooms &&
                          built.meshRooms > 0 &&
                          built.meshRooms <= auto!.rooms && (
                            <div>
                              Rrjetë 3D nga panoramat në {built.meshRooms}/{auto!.rooms} hapësira
                            </div>
                          )}
                      </>
                    ) : (
                      <span>Po shfaqet modeli i ruajtur më parë. Zgjidh “Rindërto” për ta përditësuar.</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="ap-run">
          <div className="ap-info" role="status" aria-live="polite">
            {note ||
              (!stored || legacy
                ? "Kontrollo konfigurimin e planit në Supabase."
                : draft
                  ? "Ruaj ose anulo ndryshimet në planin manual."
                  : enabledFlat || volume
                    ? scenes.length
                      ? "Përmasat janë orientuese. Llogaritja supozon kamerën 1,50 m mbi dysheme. Plani manual ruhet veçmas."
                      : idle
                    : "Aktivizo një pamje ose krijoji të dyja me një analizë.")}
          </div>
          {pending === "scan" && (
            <button
              className="ap-btn"
              type="button"
              aria-label="Anulo analizën"
              onClick={() => {
                resume.current = null;
                task.current?.abort();
              }}
            >
              Anulo
            </button>
          )}
          {pending === "write" && <span className="ap-sending">Po ruhet…</span>}
          {!pending && retry && (
            <button type="button" className="ap-btn" disabled={blocked} onClick={() => void run(retry)}>
              Provo përsëri
            </button>
          )}
          {!pending && enabledFlat && sheet?.data && (
            <button
              type="button"
              className="ap-btn"
              aria-expanded={preview}
              onClick={() => showPreview(x => !x)}
            >
              <MapIcon size={15} />
              {preview ? "Mbyll pamjen 2D" : "Shiko planin 2D"}
            </button>
          )}
          {!pending && volume && !!auto?.key && !!scenes.length && !staleModel && (
            <button type="button" className="ap-btn" disabled={blocked} onClick={() => showModel(true)}>
              <Box size={15} /> Shiko 3D
            </button>
          )}
          {!pending && (!enabledFlat || !volume) && (
            <button
              className="ap-btn ap-gold"
              type="button"
              disabled={blocked}
              onClick={() => void run({ flat: true, volume: true })}
            >
              Aktivizo 2D + 3D
            </button>
          )}
          {!pending && volume && !!scenes.length && (auto?.calibrated || fromPhotos) && (
            <button
              type="button"
              className="ap-btn"
              disabled={blocked}
              title={
                fromPhotos
                  ? "Përdor kalibrimin nëse ndodhet ende në tour.json"
                  : "Rindërto modelin pa kalibrimin e tour.json. Skedari në R2 ruhet."
              }
              onClick={() => {
                const source = fromPhotos ? "kalibrimin e tour.json, nëse gjendet" : "vetëm fotografitë 360°";
                const what = enabledFlat ? "modelin 3D dhe planin automatik 2D" : "modelin 3D";
                if (
                  window.confirm(
                    "Të rindërtoj " +
                      what +
                      " duke përdorur " +
                      source +
                      "? Rezultati i ri do të zëvendësojë atë aktual pas ruajtjes. Skedarët në R2 mbeten të njëjtë.",
                  )
                )
                  void run({ flat: enabledFlat, volume: true, force: true, photoOnly: !fromPhotos });
              }}
            >
              {fromPhotos ? "Përdor kalibrimin e tour.json" : "Rindërto nga fotot"}
            </button>
          )}
          {!pending && !!scenes.length && (enabledFlat || volume) && (
            <button
              type="button"
              className="ap-btn"
              disabled={blocked}
              title={
                auto?.calibrated
                  ? "Rindërto me kalibrimin e tour.json"
                  : "Analizo fotot përsëri edhe kur linku është i njëjtë"
              }
              onClick={() => void run({ flat: enabledFlat, volume, force: true })}
            >
              <RefreshCw size={14} />
              {auto?.r2 && volume ? "Rindërto automatikisht" : "Rindërto"}
            </button>
          )}
        </div>
      </div>
      {preview3D &&
        stored &&
        volume &&
        auto?.key &&
        scenes.length > 0 &&
        createPortal(
          <div style={{ position: "fixed", inset: 0, zIndex: 10000 }}>
            <ModelPreview
              plan={stored}
              scenes={scenes}
              active={scenes[0].id}
              editor
              close={() => showModel(false)}
              go={() => showModel(false)}
            />
          </div>,
          document.body,
        )}
      {stored && !draft && scenes.length > 1 && (volume || enabledFlat) && (
        <RoomGroups
          key={stored.rev}
          plan={stored}
          scenes={scenes}
          sets={groups}
          busy={locked}
          change={roomSets => void run({ flat: enabledFlat, volume, roomSets })}
        />
      )}
      {preview && enabledFlat && sheet?.data && stored && (
        <Suspense fallback={<p>Po hapet plani…</p>}>
          <AutoPreview key={stored.rev} plan={stored} active={null} scenes={scenes} editor />
        </Suspense>
      )}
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
