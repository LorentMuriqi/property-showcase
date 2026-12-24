import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Route, ScanLine, Square, Target, Image as ImageIcon } from "lucide-react";
import { checkTour, type CheckScene, type TourFinding } from "@/lib/auraTourChecks";
import type { MediaProgress } from "@/lib/auraMediaCheck";

type Props = {
  scenes: readonly CheckScene[];
  onReview: (finding: TourFinding) => void;
  busy: boolean;
};
const actions = { open: "Hap skenën", calibrate: "Kalibro hyrjen", return: "Përgatit kthimin",
  edit: "Shiko hotspot-in", image: "Shiko skedarët" };
const groups = [
  { id: "route", title: "Lidhjet", icon: Route },
  { id: "direction", title: "Drejtimet", icon: Target },
  { id: "media", title: "Skedarët", icon: ImageIcon },
] as const;
const control = "inline-flex items-center justify-center gap-2 text-xs font-semibold px-3 py-2 rounded-xl border hover:bg-primary/10 disabled:opacity-50 disabled:cursor-not-allowed";
const button = control + " border-primary/30 text-foreground";

/** Only the admin route imports this panel. Scans are opt-in and cancelled on scene edits or unmount. */
export function TourQualityChecks({ scenes, onReview, busy }: Props) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<TourFinding["kind"] | null>(null);
  const [limit, setLimit] = useState(6);
  const [full, setFull] = useState(false);
  const [progress, setProgress] = useState<MediaProgress | null>(null);
  const [status, setStatus] = useState<"idle" | "running" | "done" | "stopped" | "failed">("idle");
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const local = useMemo(() => checkTour(scenes), [scenes]);
  const byId = useMemo(() => new Map(scenes.map(scene => [scene.id, scene.title || "Skena " + scene.id])), [scenes]);
  const findings = useMemo(() => [...local, ...(progress?.findings ?? [])], [local, progress]);
  const visible = useMemo(() => kind ? findings.filter(item => item.kind === kind) : findings, [kind, findings]);
  const running = status === "running";

  useEffect(() => {
    setProgress(null); setStatus("idle"); setKind(null); setLimit(6);
    return () => { controller.current?.abort(); controller.current = null; };
  }, [scenes]);

  const start = async () => {
    if (controller.current) return;
    const task = new AbortController();
    controller.current = task;
    setStatus("running"); setProgress(null); setKind("media"); setLimit(6);
    try {
      const { checkMedia } = await import("@/lib/auraMediaCheck");
      await checkMedia(scenes, full, task.signal, result => {
        if (controller.current === task) setProgress(result);
      });
      if (controller.current === task) setStatus("done");
    } catch (reason) {
      if (controller.current === task) {
        task.abort();
        setError(reason instanceof Error ? reason.message : "Kontrolli nuk përfundoi.");
        setStatus("failed");
      }
    } finally {
      if (controller.current === task) controller.current = null;
    }
  };
  const stop = () => {
    controller.current?.abort();
    controller.current = null;
    setStatus("stopped");
  };
  if (!scenes.length) return null;
  return (
    <section className="glass-panel rounded-2xl border border-border" aria-label="Kontrolli i turit">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
        className="flex w-full items-center gap-3 p-4 md:px-6 text-left">
        <ScanLine className="text-primary shrink-0" size={21} />
        <span className="flex-1 text-sm font-semibold text-foreground">Kontrolli i turit</span>
        <span className="text-xs text-muted-foreground">
          {running ? "Po kontrollohen skedarët…" : findings.length ? findings.length + " për shqyrtim" : "Lidhjet në rregull"}
        </span>
        <ChevronDown size={18} className={open ? "rotate-180 text-primary" : "text-muted-foreground"} />
      </button>
      {open && (
        <div className="px-4 md:px-6 pb-5 space-y-4">
          <p className="text-sm text-muted-foreground">
            Lidhjet dhe këndet kontrollohen automatikisht. Sugjerimet nuk ruhen vetë dhe nuk e bllokojnë publikimin.
          </p>
          <div className="flex gap-2 flex-wrap">
            {groups.map(({ id, title, icon: Icon }) => (
              <button key={id} type="button" aria-pressed={kind === id}
                onClick={() => { setKind(kind === id ? null : id); setLimit(6); }}
                className={control + (kind === id ? " bg-primary/15 border-primary text-foreground" : " border-border text-muted-foreground")}>
                <Icon size={14} />{title} · {findings.filter(item => item.kind === id).length}
              </button>
            ))}
          </div>
          <div className="rounded-xl border border-border bg-muted/30 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-sm text-foreground">
                <input type="checkbox" checked={full} disabled={running}
                  onChange={event => { setFull(event.target.checked); setStatus("idle"); setProgress(null); }} />
                Kontrollo të gjitha pjesët e panoramave
              </label>
              {running ? (
                <button type="button" className={button} onClick={stop}><Square size={12} />Ndalo</button>
              ) : (
                <button type="button" className={button} onClick={() => void start()}>
                  <ScanLine size={15} />{status === "done" ? "Kontrollo sërish" : "Verifiko skedarët"}
                </button>
              )}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {full ? "Për tur të madh mund të duhen mijëra kërkesa. Kontrollohen deri në dy skedarë njëkohësisht." :
                "Kontrolli i shpejtë përfshin miniaturën, foton ose pamjen paraprake dhe një pjesë qendrore për çdo rezolucion."}
              {" "}Kontrolli verifikon nëse skedarët gjenden në server. Cilësinë e figurës mund ta shohësh në tur.
            </p>
            <div role="status" className="text-xs text-foreground">
              {status === "stopped" && "Kontrolli u ndal. Rezultatet janë të pjesshme. "}
              {status === "failed" && error + " "}
              {status === "running" && "Në proces. "}
              {status === "done" && "Kontrolli përfundoi. "}
              {progress && <span>{progress.scenes}/{scenes.length} skena · {progress.files} kontrolle · {progress.tiled} me tiles · {progress.original} me foto të vetme</span>}
            </div>
            {running && <progress className="w-full h-1.5 accent-primary" value={progress?.scenes ?? 0} max={scenes.length} />}
          </div>
          {busy && <p className="text-xs text-primary">Përfundo punën në editor përpara se të hapësh një sugjerim.</p>}
          {visible.length > 0 ? (
            <ul className="divide-y divide-border">
              {visible.slice(0, limit).map((item, index) => (
                <li key={index} className="flex flex-wrap items-center gap-3 py-3">
                  <div className="min-w-0 flex-1 basis-64">
                    <div className="text-sm font-semibold text-foreground break-words">{byId.get(item.sceneId)}</div>
                    <div className="text-sm text-muted-foreground break-words mt-1">{item.message}</div>
                  </div>
                  <button type="button" className={button} disabled={busy}
                    onClick={() => onReview(item)}>{actions[item.action]}</button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              {running ? "Rezultatet do të shfaqen këtu." :
                kind === "media" && status !== "done" ? "Verifikimi i skedarëve në internet nuk ka përfunduar." :
                "Nuk u gjetën vërejtje në kontrollet e kryera."}
            </p>
          )}
          {visible.length > limit && <button type="button" className={button} onClick={() => setLimit(n => n + 12)}>
            Shfaq më shumë ({visible.length - limit})
          </button>}
        </div>
      )}
    </section>
  );
}
