import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Scan, Trash2 } from "lucide-react";
import type { Plan, MapScene } from "@/lib/auraPlan";
import { validPlanImage } from "@/lib/auraPlan";
import { camera, covers, roomDepth, space, type Depth, type Level, type Room } from "@/lib/house/geometry";
import { encodeDepth, loadDepth, paintDepth, panorama } from "@/lib/house/media";
import { grey, stereo } from "@/lib/house/stereo";
type Props = {
  plan: Plan;
  level: Level;
  room: Room;
  scene: MapScene;
  scenes: MapScene[];
  setDepth: (url: string) => void;
  test: (data: Depth) => void;
};
export default function DepthTools({ plan, level, room, scene, scenes, setDepth, test }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const request = useRef<AbortController | undefined>(undefined);
  const [map, show] = useState<Depth>();
  const [status, say] = useState("");
  const [running, run] = useState(false);
  const [url, link] = useState(room.depth || "");
  const [selected, choose] = useState("");
  const [kind, mode] = useState("");
  const [sample, pick] = useState("");
  const [confirmed, confirm] = useState("");
  const shape = useMemo(() => space(plan, level, room, scene), [plan, level, room, scene]);
  const others = scenes.filter(s => {
    const p = plan.pins[s.id];
    return (
      s.id !== scene.id &&
      p?.floor === level.floor &&
      covers(room.polygon, p.x, p.y) &&
      camera(plan, level, s)
    );
  });
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (canvas.current && map) paintDepth(canvas.current, map);
    pick("");
  }, [map]);
  if (!shape)
    return (
      <p className="as-warn">
        Për hartën e thellësisë dhe fotot në 3D, cakto “Trego drejtimin në plan” sipër. Pa drejtim, dhoma
        shfaqet pa foto.
      </p>
    );
  const geom = shape;
  function cancel() {
    request.current?.abort();
    run(false);
    say("Llogaritja u anulua.");
  }
  async function execute(work: (signal: AbortSignal) => Promise<void>) {
    request.current?.abort();
    const job = new AbortController();
    request.current = job;
    run(true);
    say("");
    try {
      await work(job.signal);
    } catch (e) {
      if (!job.signal.aborted) say(e instanceof Error ? e.message : "Veprimi dështoi.");
    } finally {
      if (!job.signal.aborted) run(false);
    }
  }
  function basic() {
    mode("Konturi i dhomës");
    show(roomDepth(geom));
    say("Dyshemeja, muret dhe tavani llogariten nga përmasat e planit. Kjo hartë nuk kërkon ngarkim në R2.");
  }
  function match() {
    const b = others.find(s => String(s.id) === selected);
    if (!b) return;
    void execute(async signal => {
      say("Po hapen dy panoramat…");
      const a = grey(await panorama(scene, 768, signal)),
        next = grey(await panorama(b, 768, signal));
      const { depth, count } = await stereo(geom, camera(plan, level, b)!, a, next, signal, n =>
        say("Krahasimi i panoramave · " + Math.round(n * 100) + "%"),
      );
      if (signal.aborted) return;
      mode(count ? "Stereo + konturi" : "Vetëm konturi");
      show(depth);
      say(
        count
          ? count +
              " mostra brenda dhomës kaluan kontrollin dypalësh. Kontrollo rezultatin në 3D para se ta ruash."
          : "Nuk u gjetën përputhje të sigurta. Kontrollo orientimin, shkallën dhe mbivendosjen e fotove.",
      );
    });
  }
  function check() {
    if (!url || !validPlanImage(url)) {
      say("Vendos një link të drejtpërdrejtë HTTPS.");
      return;
    }
    void execute(async signal => {
      say("Po kontrollohet përmbajtja e PNG-së…");
      const data = await loadDepth(url, signal);
      if (signal.aborted) return;
      mode("PNG nga R2");
      show(data);
      confirm(url);
      say(
        url === room.depth
          ? "Harta e lidhur u hap me sukses."
          : "Harta u verifikua. Kliko “Lidhe me dhomën”, pastaj “Ruaj planin”.",
      );
    });
  }
  function sampleAt(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!map) return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) * map.width) / r.width),
      y = Math.floor(((e.clientY - r.top) * map.height) / r.height);
    const d = map.meters[y * map.width + x];
    pick(d ? d.toFixed(2) + " m" : "Pa matje");
  }
  function download() {
    if (!map) return;
    void execute(async signal => {
      const png = await encodeDepth(map);
      if (signal.aborted) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(png);
      a.download = "depth-" + scene.id + "-mm.png";
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      say(
        "PNG 16-bit në milimetra. Për të përdorur rezultatin stereo publikisht, ngarkoje në R2 dhe lidhe më poshtë.",
      );
    });
  }
  return (
    <div className="as-depth">
      <h4>Thellësia · {scene.title}</h4>
      <p>
        Konturi jep distancën deri te muret, dyshemeja dhe tavani. Mobiliet mund të duken të sheshta. Për
        detaje të brendshme mund të krahasosh dy panorama ose të lidhësh një hartë nga sensori.
      </p>
      <div className="as-row">
        <button type="button" className="ap-btn" onClick={basic} disabled={running}>
          <Scan size={16} />
          Llogarit hartën
        </button>
        {running && (
          <button className="ap-btn" type="button" onClick={cancel}>
            Anulo
          </button>
        )}
      </div>
      <details>
        <summary>Dy panorama · Stereo eksperimentale</summary>
        <p>
          Përdor dy foto të niveluara në të njëjtën dhomë dhe në të njëjtën lartësi, me pamje të përbashkët.
          Verifiko pozicionet, shkallën dhe të dy drejtimet.
        </p>
        {others.length ? (
          <div className="as-row">
            <label className="ap-grow">
              Kamera e dytë
              <select value={selected} disabled={running} onChange={e => choose(e.target.value)}>
                <option value="">Zgjidh skenën</option>
                {others.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="ap-btn" disabled={running || !selected} onClick={match}>
              Krahaso panoramat
            </button>
          </div>
        ) : (
          <p className="as-warn">
            Vendos edhe një skenë brenda këtij konturi në planin 2D dhe kalibro drejtimin e saj. Nuk duhet
            kontur i dytë për të njëjtën dhomë.
          </p>
        )}
      </details>
      <details open={!!room.depth}>
        <summary>Hartë nga R2 {room.depth ? "· e lidhur" : "· opsionale"}</summary>
        <p>
          PNG gri 16-bit, distancë radiale në mm, 2:1 dhe i njëjti orientim si panorama. 0 = pa matje. Përdor
          link publik HTTPS me CORS.
        </p>
        <div className="as-row">
          <label className="ap-grow">
            Linku i thellësisë
            <input
              placeholder="https://…/depth-1-mm.png"
              disabled={running}
              value={url}
              maxLength={4096}
              onChange={e => {
                link(e.target.value.trim());
                confirm("");
                say("");
              }}
            />
          </label>
          <button type="button" className="ap-btn" onClick={check} disabled={!url || running}>
            Verifiko PNG
          </button>
          {url && confirmed === url && url !== room.depth && (
            <button className="ap-btn ap-gold" type="button" disabled={running} onClick={() => setDepth(url)}>
              Lidhe me dhomën
            </button>
          )}
          {room.depth && (
            <button className="ap-btn" type="button" disabled={running} onClick={() => setDepth("")}>
              <Trash2 size={14} />
              Shkëput hartën
            </button>
          )}
        </div>
      </details>
      {!!status && (
        <p className="as-note" role="status">
          {status}
        </p>
      )}
      {map && (
        <div className="as-result">
          <canvas
            width={map.width}
            height={map.height}
            ref={canvas}
            aria-label="Harta e thellësisë"
            onPointerDown={e => sampleAt(e)}
            onPointerMove={e => sampleAt(e)}
            onPointerLeave={() => pick("")}
          />
          <div>
            <h4>{kind}</h4>
            <p>
              {map.width} × {map.height} px · {sample || "Lëviz mbi hartë"}
            </p>
            <div className="as-legend">
              <span>Afër</span>
              <i />
              <span>Larg</span>
            </div>
            <div className="as-row">
              <button type="button" className="ap-btn" disabled={running} onClick={() => test(map)}>
                Provo në 3D
              </button>
              <button type="button" className="ap-btn" disabled={running} onClick={download}>
                <Download size={15} />
                Shkarko PNG
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
