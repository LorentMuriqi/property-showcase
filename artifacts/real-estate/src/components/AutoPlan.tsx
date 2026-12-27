import { useMemo, useEffect, useRef, useState, useId } from "react";
import { ChevronDown, Download, Expand, Layers, MapPin, Shrink, X } from "lucide-react";
import type { Viewer } from "@photo-sphere-viewer/core";
import type { Plan, MapScene } from "@/lib/auraPlan";
import { covers, metric, type XY } from "@/lib/house/geometry";
import { readDrawing, type DrawRoom, type Part } from "@/lib/house/planDrawing";
import Board from "./AuraFloorBoard";
import "./autoPlan.css";

const decimal = (v: number, d = 1) => v.toFixed(d).replace(".", ",");
const areaText = (a: number) => "≈ " + decimal(a) + " m²";
const title = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(2, n - 1)).trimEnd() + "…" : s);
const ink = "#253740",
  muted = "#54656b",
  gold = "#ac7016",
  paper = "#f7f6ef";

// Pick an interior patch for the caption, allowing for concavities, screen
// pixel size and each camera's fixed hit radius. Tiny rooms use the selector.
function caption(room: DrawRoom, part: Part, px: number, exporting: boolean) {
  const [left, top] = room.origin,
    [w, h] = room.size;
  const pins = exporting
    ? []
    : room.ids.map(id => {
        const p = part.plan.pins[id];
        return metric([p.x, p.y], part.level);
      });
  const font =
    Math.min(exporting ? 28 : 14, Math.max(exporting ? 16 : 10, Math.min((w * px) / 7, (h * px) / 4))) / px;
  const capacity = Math.min(27, Math.floor(((w - 0.2) * 0.9) / (0.61 * font)));
  if (capacity < 4 || h < font * 1.7) return null;
  const name = title(room.name, capacity);
  const halfX = Math.max(1.2, name.length * 0.31) * font;
  const sub = areaText(room.area);
  for (const lines of [3, 2, 1]) {
    if (
      lines === 3 &&
      (room.points.length !== 4 || capacity < 14 || (!exporting && (px * w < 161 || px * h < 155)))
    )
      continue;
    if (lines === 2 && capacity < sub.length) continue;
    const half = Math.max(halfX, lines === 3 ? 3.5 * font : lines === 2 ? 2.15 * font : 0),
      high = font * (lines * 0.62);
    for (const v of [0.5, 0.27, 0.73, 0.16, 0.84, 0.39, 0.61]) {
      for (const u of [0.5, 0.33, 0.67, 0.21, 0.79]) {
        const x = left + w * u,
          y = top + h * v;
        if (pins.some(([a, b]) => Math.abs(x - a) < half + 18 / px && Math.abs(y - b) < high + 19 / px))
          continue;
        if (
          ![-1, 0, 1].every(i =>
            [-1, 0, 1].every(j => covers(room.points, x + i * (half + 0.06), y + j * (high + 0.06))),
          )
        )
          continue;
        return { x, y: y - font * 0.62 * (lines - 1), font, name, lines, sub };
      }
    }
  }
  return null;
}
function Drawing({
  part,
  active,
  pixels,
  print = false,
  onSelect,
}: {
  part: Part;
  active: number | null;
  pixels: number;
  print?: boolean;
  onSelect?: (id: number) => void;
}) {
  const key = "grid" + useId().replace(/[^a-z0-9]/gi, "");
  const { width: w, height: h } = part;
  const extent = Math.max(w, h);
  const margin = print ? extent * 0.113 : 0,
    unit = Math.min(extent / 78, w / 26);
  const minX = Math.min(...part.rooms.map(r => r.origin[0])),
    minY = Math.min(...part.rooms.map(r => r.origin[1]));
  const maxX = Math.max(...part.rooms.map(r => r.origin[0] + r.size[0])),
    maxY = Math.max(...part.rooms.map(r => r.origin[1] + r.size[1]));
  const px = pixels / w;
  const wall = Math.max(0.075, Math.min(0.155, 0.028 * Math.min(w, h)), 1.8 / px);
  const ruler = [5, 2, 1, 0.5].find(n => n < w * 0.26) ?? 0.25;
  const size = print ? Math.max(w, h) / 115 : Math.min(w / 21, 10 / px);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className="au-sheet"
      role="img"
      aria-label={"Plani i vlerësuar · " + part.name}
      viewBox={[-w / 2, -h / 2 - margin, w, h + margin * 2].join(" ")}
      width={print ? Math.round(w * px) : "100%"}
      height={print ? Math.round((h + margin * 2) * px) : "100%"}
      fontFamily="Inter, Arial, sans-serif"
      style={{ display: "block", userSelect: "none" }}
    >
      <title>{part.name + " · " + areaText(part.area)}</title>
      <defs>
        <pattern id={key} width=".5" height=".5" patternUnits="userSpaceOnUse">
          <path d="M0 .5 V0 H.5" fill="none" stroke="#dbdfd9" strokeWidth={0.65 / px} />
        </pattern>
      </defs>
      <rect x={-w / 2} y={-h / 2 - margin} width={w} height={h + 2 * margin} fill={paper} />
      <rect x={-w / 2} y={-h / 2} width={w} height={h} fill={"url(#" + key + ")"} />
      {print && (
        <g fill={ink}>
          <text
            x={-w * 0.456}
            y={-h * 0.5 - margin * 0.56}
            fontSize={unit}
            fontWeight={700}
            letterSpacing={unit * 0.13}
          >
            AURAKS / PLAN 2D
          </text>
          <text
            x={-w * 0.456}
            y={-h * 0.5 - margin * 0.19}
            fontSize={Math.min(unit * 2, w / 19)}
            fontWeight={700}
          >
            {title(part.name, Math.max(6, Math.floor((w * 0.51) / Math.min(unit * 1.36, w / 27))))}
          </text>
          <text
            x={w * 0.456}
            y={-h * 0.5 - margin * 0.19}
            fontSize={Math.min(unit * 1.5, w / 22)}
            textAnchor="end"
            fill={gold}
          >
            {areaText(part.area)}
          </text>
          <path
            d={`M${-w / 2} ${-h / 2}h${w}M${-w / 2} ${h / 2}h${w}`}
            stroke="#c7cbc8"
            strokeWidth={unit * 0.055}
          />
          <text
            x={-w * 0.453}
            y={h / 2 + margin * 0.38}
            fontWeight={600}
            fontSize={Math.min(unit * 1.06, w / 39)}
          >
            Vlerësim nga fotografitë 360°
          </text>
          <text x={-w * 0.453} y={h / 2 + margin * 0.63} fontSize={Math.min(unit, w / 79)} fill={muted}>
            Përmasat dhe kalimet janë orientuese. Verifikoji me matje në objekt.
          </text>
        </g>
      )}
      {print && (
        <g fill={muted} fontSize={unit * 1.08} fontWeight={600} textAnchor="middle">
          {/* The two dimensions describe the envelope, including any recesses. */}
          {[false, true].map(vertical => {
            const left = vertical ? minY : minX,
              right = vertical ? maxY : maxX;
            const gap = vertical ? maxX : maxY,
              end = gap + unit * 1.85;
            if (right - left < unit * 7) return null;
            return (
              <g key={Number(vertical)} transform={vertical ? "matrix(0 1 1 0 0 0)" : undefined}>
                <path
                  stroke="#708189"
                  fill="none"
                  strokeWidth={unit * 0.056}
                  d={`M${left} ${gap + 0.45 * unit}V${end + 0.38 * unit}M${right} ${gap + 0.45 * unit}V${end + 0.38 * unit}M${left} ${end}H${right}`}
                />
                <g transform={`translate(${(left + right) / 2},${end})` + (vertical ? " scale(-1 1)" : "")}>
                  <rect
                    x={-unit * 3.06}
                    y={-unit * 0.73}
                    width={unit * 6.12}
                    height={unit * 1.46}
                    fill={paper}
                  />
                  <text y={unit * 0.35}>{decimal(right - left, 2) + " m"}</text>
                </g>
              </g>
            );
          })}
        </g>
      )}
      {part.rooms.map((r, i) => {
        const selected = !print && active != null && r.ids.includes(active);
        const pts = r.points.map(pair => pair.join(",")).join(" ");
        return (
          <g
            key={r.id}
            className="au-room"
            onClick={() => onSelect?.(r.id)}
            style={{ cursor: onSelect ? "pointer" : "default" }}
          >
            <title>{r.name + " · " + areaText(r.area)}</title>
            <polygon
              points={pts}
              fill={selected ? "#fff0cc" : i % 2 ? "#eef2ef" : "#fffefa"}
              stroke={ink}
              strokeWidth={wall}
              strokeLinejoin="miter"
            />
            <polygon
              points={pts}
              fill="none"
              pointerEvents="none"
              stroke={selected ? "#c88b24" : "#86979a"}
              strokeOpacity=".20"
              strokeWidth={wall * 1.65}
            />
          </g>
        );
      })}
      {part.passages.map(({ start: [x, y], end: [a, b] }, i) => (
        <g key={i} pointerEvents="none">
          <line x1={x} y1={y} x2={a} y2={b} stroke={paper} strokeWidth={wall * 1.85} />
          <line
            x1={x}
            y1={y}
            x2={a}
            y2={b}
            stroke={gold}
            strokeWidth={Math.max(0.018, 1 / px)}
            strokeDasharray=".068 .045"
          />
          {[0, 1].map(t => (
            <line
              key={t}
              x1={(t ? a : x) - (y === b ? 0 : wall * 0.82)}
              x2={(t ? a : x) + (y === b ? 0 : wall * 0.82)}
              y1={(t ? b : y) - (x === a ? 0 : wall * 0.82)}
              y2={(t ? b : y) + (x === a ? 0 : wall * 0.82)}
              stroke={ink}
              strokeWidth={wall * 0.43}
            />
          ))}
        </g>
      ))}
      <g pointerEvents="none" textAnchor="middle" fill={ink}>
        {part.rooms.map(r => {
          const text = caption(r, part, px, print);
          if (!text) return null;
          const { x, y, font, name, sub, lines } = text;
          return (
            <g key={r.id} fontSize={font}>
              <text x={x} y={y + font * 0.33} fontWeight={700}>
                {name}
              </text>
              {lines >= 2 && (
                <text x={x} y={y + font * 1.63} fontWeight={600} fontSize={font * 0.91} fill={muted}>
                  {sub}
                </text>
              )}
              {lines === 3 && (
                <text x={x} y={y + font * 2.81} fontSize={font * 0.79} fill={muted}>
                  {decimal(r.size[0], 2) + " × " + decimal(r.size[1], 2) + " m"}
                </text>
              )}
            </g>
          );
        })}
      </g>
      {Math.min(w, h) * px > 170 && (!print || h / 2 - maxY > unit * 3.65) && (
        <g transform={`translate(${-w * 0.45},${h / 2 - size * 0.65})`} fill={ink} pointerEvents="none">
          <path
            d={`M0 ${-size * 0.45}V0H${ruler}V${-size * 0.45}`}
            stroke={ink}
            fill="none"
            strokeWidth={size * 0.11}
          />
          <text x={ruler + size * 0.49} y={size * 0.21} fontSize={size * 0.92} fontWeight={600}>
            {"≈ " + String(ruler).replace(".", ",") + " m"}
          </text>
        </g>
      )}
    </svg>
  );
}

type Props = {
  plan: Plan;
  scenes: MapScene[];
  active: number | null;
  viewer?: Viewer | null;
  onSelect?: (id: number) => void;
  close?: () => void;
  expanded?: boolean;
  resize?: () => void;
  editor?: boolean;
  manual?: () => void;
};
export default function AutoPlan({
  plan,
  scenes,
  active,
  viewer,
  onSelect,
  close,
  expanded,
  resize,
  editor,
  manual,
}: Props) {
  const list = useMemo(() => readDrawing(plan, scenes), [plan, scenes]);
  const [focus, setFocus] = useState<number | null>(null);
  const selected = editor ? focus : active;
  const here = list.find(s => selected != null && s.sceneIds.has(selected))?.id;
  const [key, choose] = useState(here);
  const part = list.find(s => s.id === key) ?? list.find(s => s.id === here) ?? list[0];
  const output = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (here) choose(here);
  }, [here, selected]);
  function save() {
    const svg = output.current?.querySelector("svg");
    if (!svg || !part) return;
    const file = new Blob([new XMLSerializer().serializeToString(svg)], {
      type: "image/svg+xml;charset=utf-8",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = "Auraks-Plan-2D-" + (list.indexOf(part) + 1) + ".svg";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }
  if (!part)
    return (
      <div className="au-map-error">
        Plani kërkon rindërtim.{" "}
        {manual && (
          <button type="button" onClick={manual}>
            Plani manual
          </button>
        )}
        {close && (
          <button type="button" onClick={close}>
            Mbyll
          </button>
        )}
      </div>
    );
  const go = (id: number) => {
    if (editor) setFocus(id);
    else onSelect?.(id);
  };
  return (
    <div className={"au-blueprint" + (editor ? " au-preview" : "")}>
      <header>
        <Layers size={17} />
        <label className="au-list">
          <select
            aria-label="Zgjidh katin"
            value={part.id}
            onChange={e => {
              choose(e.target.value);
              if (editor) setFocus(null);
            }}
          >
            {list.map(t => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          {list.length > 1 && <ChevronDown size={14} />}
        </label>
        {manual && (
          <button type="button" onClick={manual} className="au-manual">
            Manual
          </button>
        )}
        {editor && (
          <button type="button" className="au-save-plan" aria-label="Shkarko planin SVG" onClick={save}>
            <Download size={15} /> SVG
          </button>
        )}
        {resize && (
          <button
            type="button"
            className="aura-action"
            onClick={resize}
            aria-label={expanded ? "Zvogëlo planin" : "Zmadho planin"}
          >
            {expanded ? <Shrink size={16} /> : <Expand size={16} />}
          </button>
        )}
        {close && (
          <button type="button" className="aura-action" aria-label="Mbyll planin" onClick={close}>
            <X size={18} />
          </button>
        )}
      </header>
      <div className="au-map">
        <Board
          key={part.id}
          expanded={editor || expanded}
          plan={part.plan}
          floor={part.plan.floors[0]}
          scenes={scenes}
          active={selected}
          viewer={viewer}
          onSelect={go}
          vector={{
            ratio: part.width / part.height,
            draw: width => <Drawing part={part} active={selected} onSelect={go} pixels={width} />,
          }}
        />
      </div>
      <footer>
        <MapPin size={15} />
        <label className="au-list">
          <select
            aria-label="Shko te skena"
            value={selected && part.sceneIds.has(selected) ? selected : ""}
            onChange={e => go(Number(e.target.value))}
          >
            <option value="" disabled>
              Zgjidh skenën
            </option>
            {scenes.map((s, i) =>
              part.sceneIds.has(s.id) ? (
                <option key={s.id} value={s.id}>
                  {i + 1} · {s.title || "Skena " + (i + 1)}
                </option>
              ) : null,
            )}
          </select>
          <ChevronDown size={14} />
        </label>
        <span title="Sipërfaqe e vlerësuar nga panoramat" className="au-area">
          {areaText(part.area)}
        </span>
      </footer>
      {(editor || expanded) && (
        <div className="au-disclaimer">
          Përmasa orientuese nga fotot 360° · Vijat e ndërprera tregojnë kalime të mundshme.
        </div>
      )}
      {editor && (
        <div hidden ref={output}>
          <Drawing
            part={part}
            active={null}
            print
            pixels={Math.min(1580, (1810 * part.width) / part.height)}
          />
        </div>
      )}
    </div>
  );
}
