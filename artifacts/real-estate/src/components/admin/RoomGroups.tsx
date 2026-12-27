import { useMemo, useState } from "react";
import { Layers } from "lucide-react";
import type { MapScene, Plan } from "@/lib/auraPlan";
import "./roomGroups.css";

function floorOf(plan: Plan, id: number) {
  return plan.pins[id]?.floor ?? plan.floors[0].id;
}
// Store stable scene IDs only. A newly imported scene is never silently
// added to a confirmed room. Ignore stale IDs, mixed floors and duplicates.
export function cleanRoomSets(plan: Plan, scenes: MapScene[], raw?: number[][]) {
  const groups: number[][] = [];
  if (!Array.isArray(raw)) return groups;
  const available = new Set(scenes.map(s => s.id));
  for (const ids of raw) {
    if (!Array.isArray(ids)) continue;
    const local = new Map<string, number[]>();
    for (const id of ids) {
      if (!available.delete(id)) continue;
      const f = floorOf(plan, id);
      if (!local.has(f)) local.set(f, []);
      local.get(f)!.push(id);
    }
    for (const group of local.values()) if (group.length >= 2) groups.push(group.sort((a, b) => a - b));
  }
  return groups.sort((a, b) => a[0] - b[0]);
}

type Props = {
  plan: Plan;
  scenes: MapScene[];
  sets: number[][];
  busy: boolean;
  change: (sets: number[][]) => void;
};
export function RoomGroups({ plan, scenes, sets, busy, change }: Props) {
  const [open, expand] = useState(false);
  const [picked, select] = useState<number[]>([]);
  const [floor, choose] = useState("");
  const floors = useMemo(() => {
    const use = new Set(scenes.map(s => floorOf(plan, s.id)));
    return plan.floors.filter(f => use.has(f.id));
  }, [plan, scenes]);
  const level = floors.find(f => f.id === floor) ?? floors[0];
  const inView = (id: number) => level.id === floorOf(plan, id);
  const ids = scenes.filter(s => inView(s.id)).map(s => s.id);
  const groupIndex = new Map<number, number>();
  sets.forEach((set, i) => set.forEach(id => groupIndex.set(id, i + 1)));
  const local = sets.filter(s => inView(s[0]));
  const joined = local.some(s => s.length === ids.length);
  const checked = picked.filter(id => ids.includes(id));
  const merge = (members: number[]) => {
    const take = new Set(members);
    if (take.size < 2 || busy) return;
    const remaining = sets.map(group => group.filter(id => !take.has(id))).filter(g => g.length >= 2);
    change([...remaining, [...take]]);
  };
  const approximate = plan.auto3d?.approximate ?? 0;
  return (
    <section className="ar-groups" aria-label="Grupimi i pikave">
      <div className="ar-row">
        <div className="ar-summary">
          <strong>
            <Layers size={17} />
            Pikat e dhomës
          </strong>
          <p>
            {joined
              ? ids.length + " pika në 1 dhomë të konfirmuar"
              : local.length
                ? local.length +
                  (local.length === 1 ? " dhomë e konfirmuar" : " dhoma të konfirmuara") +
                  " · " +
                  ids.length +
                  " pika në kat"
                : "Grupim automatik · " + ids.length + " pika"}
          </p>
        </div>
        {floors.length > 1 && (
          <select
            aria-label="Kati për grupim"
            disabled={busy}
            value={level.id}
            onChange={e => {
              choose(e.target.value);
              select([]);
            }}
          >
            {floors.map(f => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        )}
        {ids.length > 1 && !joined && (
          <button
            type="button"
            className="ap-btn ar-group-all"
            disabled={busy}
            onClick={() => merge(ids)}
            title="Bashko të gjitha pikat e këtij kati në një dhomë dhe rindërto pamjet aktive"
          >
            Të gjitha në 1 dhomë
          </button>
        )}
        {ids.length > 1 && (
          <button
            type="button"
            className="ap-btn"
            disabled={busy}
            aria-expanded={open}
            onClick={() => {
              expand(!open);
              select([]);
            }}
          >
            {open ? "Mbyll zgjedhjen" : "Zgjidh pikat"}
          </button>
        )}
        {local.length > 0 && (
          <button
            type="button"
            className="ap-btn"
            disabled={busy}
            onClick={() => change(sets.filter(s => !inView(s[0])))}
          >
            Rikthe automatikën
          </button>
        )}
      </div>
      <p className="ar-help">
        {joined
          ? "Të gjitha pikat e këtij kati llogariten në një sipërfaqe. Zgjedhja ruhet për rindërtimet e ardhshme."
          : ids.length < 2
            ? "Duhen të paktën dy pika në të njëjtin kat."
            : "Nëse disa panorama tregojnë të njëjtën dhomë, bashko vetëm pikat e saj. Çdo pikë mbetet e navigueshme."}
      </p>
      {approximate > 0 && (
        <p className="ar-warning">
          Pika me pozicion të përafërt në tur · {approximate}. Kontrollo orientimin dhe lidhjet mes
          panoramave.
        </p>
      )}
      {open && ids.length > 1 && (
        <div className="ar-detail">
          <p>
            Zgjidh pikat që i përkasin një dhome. Pikat e zgjedhura do të kalojnë në të njëjtin grup. Pamjet
            aktive do të rindërtohen dhe ruhen.
          </p>
          <div className="ar-grid">
            {scenes.map((s, i) =>
              inView(s.id) ? (
                <label key={s.id} className={checked.includes(s.id) ? "ar-checked" : ""}>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={checked.includes(s.id)}
                    onChange={e =>
                      select(e.target.checked ? [...checked, s.id] : checked.filter(id => id !== s.id))
                    }
                  />
                  <span>
                    {i + 1} · {s.title || "Skena " + (i + 1)}
                  </span>
                  {groupIndex.has(s.id) && <small>Grupi {groupIndex.get(s.id)}</small>}
                </label>
              ) : null,
            )}
          </div>
          <div className="ar-row">
            <button
              type="button"
              className="ap-btn ap-gold"
              disabled={busy || checked.length < 2}
              onClick={() => merge(checked)}
            >
              Bashko pikat ({checked.length})
            </button>
            <button
              type="button"
              className="ap-btn"
              disabled={busy || !checked.length}
              onClick={() => select([])}
            >
              Pastro zgjedhjen
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
