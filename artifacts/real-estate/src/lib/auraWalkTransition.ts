import { tileDrawPlan } from "./auraEntryDetail";
import type { Position, Viewer } from "@photo-sphere-viewer/core";
import type { EquirectangularTilesAdapter } from "@photo-sphere-viewer/equirectangular-tiles-adapter";
import { getAuraSphereRadius, type AuraTilesAdapter } from "./auraTileAssets";

type Panorama = ReturnType<EquirectangularTilesAdapter["createMesh"]>;
type Vector = Panorama["position"];
type DrawGroup = { start: number; count: number; materialIndex: number };
type Layer = Panorama["children"][number] & {
  isMesh: true;
  geometry: {
    groups: DrawGroup[];
    index: unknown;
    parameters?: { phiLength?: number; thetaLength?: number };
    getAttribute(name: string): { itemSize: number; array: Float32Array; needsUpdate: boolean };
  };
  material: { isShaderMaterial?: boolean } | BlankMaterial[];
};
type BlankMaterial = { visible: boolean; transparent: boolean; opacity: number; map?: unknown };
type Link = Position & { toSceneId?: number; to_scene_id?: number | null };
type Step = Position & { back?: Position; start: Position };
type TransitionOptions = { position?: Position; sphereCorrection?: unknown };
type Transition = { rotation?: boolean; effect?: string };
type Renderer = {
  mesh?: Panorama;
  transition(data: { auraSource?: { tiled: boolean } }, options: TransitionOptions, transition: Transition): PromiseLike<boolean>;
};

const halfPi = Math.PI / 2;
const arc = (x: number) => Math.atan2(Math.sin(x), Math.cos(x));
const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x));
const pitch = (x: number) => clamp(x, -halfPi + 0.02, halfPi - 0.02);
const smooth = (x: number) => x * x * (3 - 2 * x);

// PSV supplies inOutCubic opacity. Recover its phase so the camera can use a
// gentler acceleration without a second clock, timer or requestAnimationFrame.
function travel(opacity: number) {
  const head = Math.cbrt(Math.min(opacity, 1 - opacity) * 0.25);
  return smooth(opacity <= 0.5 ? head : 1 - head);
}

// Express distances in camera heights. Floor markers are only an estimate.
// Inconsistent elevations, stairs and one-way links get a shorter baseline.
function stride(step: Step) {
  const down = -step.pitch;
  const backDown = step.back ? -step.back.pitch : null;
  if (down < 0.12 || (backDown !== null && (backDown < 0.12 || Math.abs(backDown - down) > 0.28))) {
    return 0.56;
  }
  const angle = backDown === null ? down : (down + backDown) / 2;
  return clamp(1 / Math.tan(angle), 0.24, backDown === null ? 1.04 : 1.48);
}

function isFullSphere(mesh: Panorama) {
  const base = mesh.children?.[0] as Layer | undefined;
  const shape = base?.geometry?.parameters;
  return !!base?.isMesh && base.visible && !Array.isArray(base.material) && !base.material.isShaderMaterial &&
    Math.abs((shape?.phiLength ?? 0) - 2 * Math.PI) < 1e-5 &&
    Math.abs((shape?.thetaLength ?? 0) - Math.PI) < 1e-5;
}

type Undo = () => void;

// Intersect rays from both cameras with a shared floor, ceiling and four
// walls with bevelled corners. The base and detailed tiles use identical
// depths. Only radial distance changes, so the texture UVs stay untouched.
// Run once at the start of a step. The original buffers are restored exactly.
function project(mesh: Panorama, forward: Vector, offset: number, scale: number, undo: Undo[]) {
  const inversePose = mesh.quaternion.clone().invert();
  const up = forward.clone().set(0, 1, 0).applyQuaternion(inversePose);
  const axis = forward.clone().applyQuaternion(inversePose);
  const side = forward.clone().set(forward.z, 0, -forward.x).applyQuaternion(inversePose);
  // The end walls move apart with the length of the step. Clipping the four
  // corners limits lateral stretching when walking diagonally through a room.
  const width = 1.80;
  const halfLength = 1.85 + Math.abs(offset);
  const corner = width + halfLength - 0.44;
  const front = 1 / (halfLength - offset), rear = 1 / (halfLength + offset);
  const frontCorner = 1 / (corner - offset), rearCorner = 1 / (corner + offset);
  for (const layer of mesh.children as Layer[]) {
    if (!layer.visible) continue;
    const attribute = layer.geometry?.getAttribute?.("position");
    if (attribute?.itemSize !== 3 || !(attribute.array instanceof Float32Array) ||
        attribute.array.length > 3 * 13000) return false;
    const buffer = attribute.array;
    const original = buffer.slice();
    undo.push(() => { buffer.set(original); attribute.needsUpdate = true; });
    // The ray can have any length. Solving for inverse depth avoids normalizing
    // each vertex. Camera height = 1 and ceiling clearance = 0.90.
    for (let i = 0; i < buffer.length; i += 3) {
      const x = buffer[i], y = buffer[i + 1], z = buffer[i + 2];
      const vertical = x * up.x + y * up.y + z * up.z;
      const along = x * axis.x + y * axis.y + z * axis.z;
      const across = Math.abs(x * side.x + y * side.y + z * side.z);
      const wall = Math.max(across / width, along * front, -along * rear,
        (across + along) * frontCorner, (across - along) * rearCorner);
      const ratio = scale / Math.max(wall, -vertical, vertical / 0.90);
      buffer[i] = x * ratio;
      buffer[i + 1] = y * ratio;
      buffer[i + 2] = z * ratio;
    }
    attribute.needsUpdate = true;
  }
  return true;
}

const isBlank = (material: BlankMaterial) =>
  material.visible && material.transparent && material.opacity === 0 && !material.map;

// PSV starts loading destination tiles only after transition-done. Skip the
// empty draw groups during the warm-up render and every frame of the walk.
function skipEmptyTiles(mesh: Panorama, incoming: boolean, undo: Undo[]) {
  const layer = mesh.children[1] as Layer | undefined;
  const materials = layer?.material;
  if (!layer?.visible || !Array.isArray(materials) || !materials.length) return;
  if (incoming && isBlank(materials[0]) && materials.every(m => m === materials[0])) {
    layer.visible = false;
    undo.push(() => { layer.visible = true; });
  } else {
    const blank = materials.find(isBlank);
    if (blank) {
      blank.visible = false;
      undo.push(() => { blank.visible = true; });
    }
  }
}

// Each visible texture gets a single submission when the geometry is compatible.
// Swap only the draw list for the synchronous WebGL render. Outside it PSV
// always sees every original face, including when a pending tile resolves.
export function installAuraTileBatch(viewer: Viewer) {
  type Draw = { render(scene: unknown, camera: unknown): void };
  const renderer = viewer.renderer as unknown as {
    mesh?: Panorama;
    customRenderer?: Draw;
    setCustomRenderer?: (factory: ((gl: Draw) => Draw) | null) => void;
  };
  if (renderer.customRenderer || typeof renderer.setCustomRenderer !== "function") return;

  // Resolve the active mesh afresh: the first frame after the swap and late
  // tile updates must use the destination, without retaining the previous mesh.
  const spans: DrawGroup[] = [];
  const grouped = <T>(draw: () => T): T => {
    const mesh = renderer.mesh;
    const tiles = mesh?.children?.[1] as Layer | undefined;
    const materials = tiles?.material;
    const geometry = tiles?.geometry;
    const groups = geometry?.groups;
    if (!mesh?.visible || !tiles?.visible || !Array.isArray(materials) || !geometry ||
        !groups?.length || groups.length !== materials.length || groups.length > 2048) return draw();
    const plan = tileDrawPlan(mesh);
    if (plan) {
      const index = geometry.index;
      geometry.index = plan.index;
      geometry.groups = plan.spans;
      try { return draw(); }
      finally { geometry.groups = groups; geometry.index = index; }
    }
    // Alternative segment layouts retain the contiguous-span optimization.
    let count = 0;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      const material = materials[group.materialIndex];
      if (!material?.visible || isBlank(material)) continue;
      const previous = spans[count - 1];
      if (previous && materials[previous.materialIndex] === material &&
          previous.start + previous.count === group.start) {
        previous.count += group.count;
      } else {
        const span = spans[count] ??= { start: 0, count: 0, materialIndex: 0 };
        span.start = group.start;
        span.count = group.count;
        span.materialIndex = group.materialIndex;
        count++;
      }
    }
    spans.length = count;
    geometry.groups = spans;
    try { return draw(); }
    finally { geometry.groups = groups; }
  };

  let installed: Draw | undefined;
  renderer.setCustomRenderer(gl => {
    installed = { render: (scene, camera) => grouped(() => gl.render(scene, camera)) };
    return installed;
  });
  return {
    dispose() {
      if (installed && renderer.customRenderer === installed) renderer.setCustomRenderer?.(null);
    },
  };
}

// The camera remains owned by PSV, including live dragging. Move its two
// temporary frames of reference, never the viewer's FOV or the markers.
function createMotion(viewer: Viewer, from: Panorama, to: Panorama, step: Step,
    departure: Position, arrival: Position, undo: Undo[]) {
  const a = from.parent, b = to.parent;
  const radius = getAuraSphereRadius(from);
  if (!a || !b || a === b || a.parent !== b.parent || !a.quaternion || !b.quaternion ||
      !radius || !Number.isFinite(radius) || radius <= 0 || !isFullSphere(from) || !isFullSphere(to) ||
      a.quaternion.w !== 1 || viewer.config.fisheye || from.children.length !== 2 || to.children.length !== 2) {
    return null;
  }

  const start = a.position.clone(), end = b.position.clone();
  const qa = a.quaternion.clone(), qb = b.quaternion.clone();
  const showA = from.visible, showB = to.visible;
  undo.push(() => {
    a.position.copy(start); b.position.copy(end);
    a.quaternion.copy(qa); b.quaternion.copy(qb);
    from.visible = showA; to.visible = showB;
  });

  const heading = arc(step.yaw - departure.yaw);
  const backHeading = step.back ? step.back.yaw + Math.PI : arrival.yaw + heading;
  // A unique reverse link registers the two panorama headings. Ease into a
  // saved entry direction without forcing a spin when calibration is unusual.
  const turn = clamp(arc(arrival.yaw + heading - backHeading), -0.70, 0.70);
  const tilt = clamp(arrival.pitch - departure.pitch, -0.42, 0.42);
  const axis = (yaw: number) => viewer.dataHelper.sphericalCoordsToVector3({ yaw, pitch: 0 }).normalize();
  const out = axis(step.yaw), into = axis(arrival.yaw + heading - turn);
  const distance = stride(step);
  // Fit the entire proxy, including its displaced centre, inside PSV's far plane.
  const scale = radius * 0.42;
  if (!project(from, out, -distance / 2, scale, undo) ||
      !project(to, into, distance / 2, scale, undo)) return null;

  const up = out.clone().set(0, 1, 0), right = out.clone().set(1, 0, 0);
  const temp = qa.clone();
  let progress = 0;
  const pose = (view: Position, target: Position) => {
    // Map each scene's local bearing to the current camera basis. Recompute
    // the pitch axis on drag so the hand-off has no roll or heading snap.
    const align = (group: typeof a, yaw: number, deltaPitch: number) => {
      group.quaternion.setFromAxisAngle(up, -view.yaw)
        .multiply(temp.setFromAxisAngle(right, deltaPitch))
        .multiply(temp.setFromAxisAngle(up, yaw));
    };
    align(a, view.yaw + progress * turn, progress * tilt);
    align(b, target.yaw - (1 - progress) * turn, target.pitch - view.pitch - (1 - progress) * tilt);
    a.position.copy(out).applyQuaternion(a.quaternion).multiplyScalar(-progress * distance * scale).add(start);
    b.position.copy(into).applyQuaternion(b.quaternion).multiplyScalar((1 - progress) * distance * scale).add(end);
  };

  return {
    pose,
    tick(opacity: number, view: Position, target: Position) {
      progress = travel(clamp(opacity, 0, 1));
      const blend = smooth(clamp((progress - 0.28) / 0.44, 0, 1));
      from.visible = showA && blend < 1;
      to.visible = showB && blend > 0;
      pose(view, target);
      return blend;
    },
  };
}

/** One controller per public or preview viewer. No assets or scene data are changed. */
export function installAuraWalkTransition(viewer: Viewer) {
  // These two internal entry points are also used by the original viewer.
  // Keep the adapter and native transition responsible for loading and disposal.
  const renderer = viewer.renderer as unknown as Renderer;
  const adapter = (viewer as unknown as { adapter: EquirectangularTilesAdapter }).adapter;
  const nativeTransition = renderer.transition;
  let batch: ReturnType<typeof installAuraTileBatch>;
  const prepareBatch = () => {
    if (renderer.mesh?.children?.[1]?.visible) batch ??= installAuraTileBatch(viewer);
  };
  viewer.addEventListener("panorama-loaded", prepareBatch);
  let pending: Step | undefined;
  let stop: (() => void) | undefined;
  const clear = () => { pending = undefined; stop?.(); };

  if (typeof nativeTransition === "function") {
    renderer.transition = function (data, options, transition) {
      stop?.();
      const step = pending;
      pending = undefined;
      const entry = options.position;
      if (!entry || !Number.isFinite(entry.yaw) || !Number.isFinite(entry.pitch) || transition.rotation) {
        return nativeTransition.call(this, data, options, transition);
      }

      const departure = viewer.getPosition();
      const arrival = { ...entry };
      if (step) {
        // Include motion while the destination was decoding.
        arrival.yaw = arc(entry.yaw + arc(departure.yaw - step.start.yaw));
        arrival.pitch = pitch(entry.pitch + departure.pitch - step.start.pitch);
      }
      const live = { ...options, position: { ...arrival } };
      const undo: Undo[] = [];
      const reset = () => { while (undo.length) undo.pop()!(); };
      let motion: ReturnType<typeof createMotion> = null;
      let detail: ReturnType<AuraTilesAdapter["attachEntryDetail"]>;
      let view = departure;
      const track = () => {
        view = viewer.getPosition();
        live.position.yaw = arc(arrival.yaw + arc(view.yaw - departure.yaw));
        live.position.pitch = pitch(arrival.pitch + view.pitch - departure.pitch);
        motion?.pose(view, live.position);
      };
      const finish = () => {
        if (stop !== finish) return;
        stop = undefined;
        viewer.removeEventListener("position-updated", track);
        reset();
        motion = null;
      };
      stop = finish;
      viewer.addEventListener("position-updated", track);

      const from = renderer.mesh;
      let priming = true;
      let warmupMesh: Panorama | undefined;
      if (step && from && transition.effect === "fade" && !options.sphereCorrection &&
          Math.abs(arc(step.yaw - departure.yaw)) < halfPi && typeof adapter.setTextureOpacity === "function") {
        // Begin only on real hotspot navigation. The same batching keeps the
        // newly arrived tiles cheap while they replace their preview.
        if (from.children?.[1]?.visible || data?.auraSource?.tiled) {
          batch ??= installAuraTileBatch(viewer);
        }
        const nativeOpacity = adapter.setTextureOpacity;
        let incoming: Panorama | undefined;
        let disabled = false;
        const restoreOpacity = () => { adapter.setTextureOpacity = nativeOpacity; };
        undo.push(restoreOpacity);
        adapter.setTextureOpacity = function (mesh, opacity) {
          if (disabled || mesh === from || (incoming && mesh !== incoming)) {
            return nativeOpacity.call(this, mesh, opacity);
          }
          let blend = opacity;
          try {
            if (!incoming) {
              incoming = mesh;
              if (!batch) skipEmptyTiles(from, false, undo);
              if (data.auraSource?.tiled && isFullSphere(mesh) && isFullSphere(from)) {
                detail = (adapter as AuraTilesAdapter).attachEntryDetail?.(mesh, arrival);
              }
              skipEmptyTiles(mesh, true, undo);
              // In PSV 5 the unattached mesh is primed on an offscreen target.
              // Only its new base texture needs warming. Restore the source
              // synchronously, before any frame is displayed.
              if (priming && !mesh.parent && opacity === 0 && from.visible && isFullSphere(mesh)) {
                warmupMesh = from;
                from.visible = false;
              }
            }
            // The first call (opacity 0) occurs before the temporary group is
            // attached. Wait for the native animation's first real tick.
            if (mesh.parent && opacity < 1) {
              if (!motion) {
                motion = createMotion(viewer, from, mesh, step, departure, arrival, undo);
                if (!motion) { disabled = true; reset(); }
              }
              if (motion) {
                blend = motion.tick(opacity, view, live.position);
                // Fade detail over the opaque destination only, never double-blend
                // the outgoing scene or introduce a rectangular seam mid-fade.
                if (detail && blend === 1) detail.show(smooth(clamp((travel(opacity) - 0.72) / 0.12, 0, 1)));
              }
            } else if (opacity === 1) {
              // PSV reuses the outgoing parent for the destination on commit.
              // Restore before it swaps the meshes, including on very short runs.
              finish();
            }
          } catch {
            // Unknown renderer layout: revert every change and keep native fade.
            disabled = true;
            motion = null;
            reset();
          }
          nativeOpacity.call(this, mesh, blend);
        };
      }

      try {
        const animation = nativeTransition.call(this, data, live, transition);
        void animation.then(finish, finish);
        return animation;
      } catch (error) {
        finish();
        throw error;
      } finally {
        priming = false;
        if (warmupMesh) warmupMesh.visible = true;
      }
    };
  }

  return {
    prepare(yaw: number, elevation: number, start: Position, sourceId: number, links: readonly Link[]) {
      if (!Number.isFinite(yaw) || !Number.isFinite(elevation)) return;
      const reverse = links.filter(link => Number(link.toSceneId ?? link.to_scene_id) === sourceId);
      const back = reverse.length === 1 && Number.isFinite(reverse[0].yaw) && Number.isFinite(reverse[0].pitch)
        ? reverse[0] : undefined;
      pending = { yaw, pitch: elevation, start, back };
    },
    clear,
    dispose() {
      // A preview can remount in the same turn as a save. The plugin may
      // still be resolving its first node before the loader or RAF even exists.
      // Invalidate that request using PSV's own superseded-node guard.
      const plugin = viewer.getPlugin("virtual-tour") as unknown as { state?: { loadingNode?: string | null } } | undefined;
      if (plugin?.state?.loadingNode != null) plugin.state.loadingNode = null;
      // Stop PSV's pending RAF before the tiles adapter destroys its base adapter.
      viewer.state.transitionAnimation?.cancel?.();
      clear();
      viewer.removeEventListener("panorama-loaded", prepareBatch);
      batch?.dispose();
      if (typeof nativeTransition === "function") renderer.transition = nativeTransition;
    },
  };
}
