/** Local, read-only checks. These recommendations never change publication rules. */
export type CheckLink = {
  id: number; scene_id: number; to_scene_id: number;
  yaw: number; pitch: number; target_yaw: number | null; target_pitch: number | null;
};
export type CheckScene = {
  id: number; title: string; is_default: boolean; hotspots: CheckLink[];
  image_url: string; thumbnail_url: string | null; initial_yaw: number | null; initial_pitch: number | null;
};
export type ReviewAction = "open" | "image" | "return" | "calibrate" | "edit";
export type TourFinding = {
  sceneId: number; hotspotId?: number; action: ReviewAction;
  kind: "route" | "direction" | "media"; message: string;
};
const wrap = (radians: number) => Math.atan2(Math.sin(radians), Math.cos(radians));
const degrees = (radians: number) => Math.round(Math.abs(radians) * 180 / Math.PI);
const valid = (x: number | null): x is number => x !== null && Number.isFinite(x);
const nameOf = (scene: CheckScene) => scene.title.trim() || "Skena " + scene.id;

export function entryReference(target: CheckScene, link: CheckLink) {
  const reverse = target.hotspots.filter(item => item.to_scene_id === link.scene_id);
  const single = reverse.length === 1 && valid(reverse[0].yaw) ? reverse[0] : null;
  const yaw = single ? wrap(single.yaw + Math.PI) : null;
  const pitch = valid(link.target_pitch) ? link.target_pitch : target.initial_pitch ?? 0;
  return {
    count: reverse.length,
    orientation: yaw === null ? null : { yaw, pitch },
    deviation: yaw !== null && valid(link.target_yaw) ? degrees(wrap(link.target_yaw - yaw)) : null,
  };
}

/** An entry bearing can approximate the return direction only on level ground. */
export function returnPlacement(link: CheckLink) {
  if (!valid(link.target_yaw) || !valid(link.pitch) || link.pitch >= -.14 || link.pitch <= -1.38 ||
      (valid(link.target_pitch) && Math.abs(link.target_pitch) > .65)) return null;
  return { yaw: wrap(link.target_yaw + Math.PI), pitch: link.pitch };
}

function visit(start: number, graph: Map<number, Set<number>>) {
  const seen = new Set([start]);
  for (const id of seen) for (const next of graph.get(id) ?? []) seen.add(next);
  return seen;
}

export function checkTour(scenes: readonly CheckScene[]): TourFinding[] {
  if (!scenes.length) return [];
  const byId = new Map(scenes.map(scene => [scene.id, scene]));
  const out = new Map(scenes.map(scene => [scene.id, new Set<number>()]));
  const incoming = new Map(scenes.map(scene => [scene.id, new Set<number>()]));
  const defaults = scenes.filter(scene => scene.is_default);
  const findings: TourFinding[] = [];
  const defaultsValid = defaults.length === 1;
  const add = (scene: CheckScene, kind: TourFinding["kind"], message: string,
    action: ReviewAction = "open", link?: CheckLink) =>
    findings.push({ sceneId: scene.id, hotspotId: link?.id, kind, action, message });

  if (!defaultsValid) add(scenes[0], "route", "Zgjidh një skenë të vetme nisjeje për të kontrolluar rrugët.");
  for (const scene of scenes) {
    if (!scene.image_url.trim()) add(scene, "media", "Mungon panorama 360°.", "image");
    if (!scene.thumbnail_url?.trim()) add(scene, "media", "Mungon miniatura. Do të përdoret figura rezervë.", "image");
    if (!valid(scene.initial_yaw) || !valid(scene.initial_pitch))
      add(scene, "direction", "Mungon këndi fillestar i skenës.");
    const previous: CheckLink[] = [];
    for (const link of scene.hotspots) {
      const target = byId.get(link.to_scene_id);
      if (!target || target === scene || link.scene_id !== scene.id) {
        add(scene, "route", "Hotspot me destinacion të pavlefshëm.", "edit", link);
        continue;
      }
      if (target.image_url.trim() && scene.image_url.trim()) {
        out.get(scene.id)!.add(target.id);
        incoming.get(target.id)!.add(scene.id);
      }
      const targetName = nameOf(target);
      const ref = entryReference(target, link);
      const close = previous.find(item => Math.hypot(
        wrap(link.yaw - item.yaw) * Math.cos((link.pitch + item.pitch) / 2),
        link.pitch - item.pitch) < .07);
      if (close) {
        const reason = close.to_scene_id === link.to_scene_id ?
          "Dy lidhje pothuajse në të njëjtën pikë për " + targetName :
          "Pikat për " + nameOf(byId.get(close.to_scene_id)!) + " dhe " + targetName + " janë shumë afër";
        add(scene, "route", reason + ". Kontrollo vendosjen.", "edit", link);
      }
      const repeated = previous.some(item => item.to_scene_id === target.id);
      previous.push(link);
      if (!ref.count && !repeated) {
        add(scene, "route", "Nuk ka kthim të drejtpërdrejtë nga " + targetName + ". Nëse rruga është njëkahëshe, lëre kështu.", "return", link);
      }
      const notes: string[] = [];
      if (!valid(link.target_yaw) || !valid(link.target_pitch)) notes.push("Hyrja nuk është kalibruar.");
      if (ref.count > 1) notes.push("Ka disa pika kthimi. Zgjidh këndin me dorë.");
      if (ref.deviation !== null && ref.deviation > 55) notes.push("Këndi i ruajtur ndryshon " + ref.deviation + "° nga sugjerimi i bazuar te pika e kthimit.");
      if (valid(link.target_pitch) && Math.abs(link.target_pitch) > .70)
        notes.push("Pamja e hyrjes anon " + degrees(link.target_pitch) + "° " + (link.target_pitch > 0 ? "lart." : "poshtë."));
      if (notes.length) add(scene, "direction", "Drejt " + targetName + ". " + notes.join(" "), "calibrate", link);
      if (Math.abs(link.pitch) > 1.38) add(scene, "direction", "Pika drejt " + targetName + " është pothuajse vertikale.", "edit", link);
    }
  }
  if (defaultsValid && scenes.length > 1) {
    const start = defaults[0].id;
    const reachable = visit(start, out), returns = visit(start, incoming);
    for (const scene of scenes) {
      if (!reachable.has(scene.id)) add(scene, "route", "Nuk arrihet nga nisja përmes hotspot-eve.");
      else if (!out.get(scene.id)!.size) add(scene, "route", "Nuk ka dalje përmes hotspot-eve.");
      else if (!returns.has(scene.id)) add(scene, "route", "Nga kjo skenë nuk ka rrugë kthimi te nisja.");
    }
  }
  return findings;
}
