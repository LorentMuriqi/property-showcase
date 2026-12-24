import { utils, type Viewer } from "@photo-sphere-viewer/core";
import type { EquirectangularTilesAdapter } from "@photo-sphere-viewer/equirectangular-tiles-adapter";
import { hasAuraFramePressure } from "./auraPerformance";

type Group = ReturnType<EquirectangularTilesAdapter["createMesh"]>;
type Texture = ReturnType<typeof utils.createTexture>;
type Material = {
  clone(): Material; map: Texture | null; opacity: number; visible: boolean;
  transparent: boolean; depthWrite: boolean; depthTest: boolean; dispose(): void;
};
type Span = { start: number; count: number; materialIndex: number };
type DrawIndex = { count: number; array: Uint16Array; clone(): DrawIndex; needsUpdate: boolean };
type Layer = Group["children"][number] & {
  material: Material[];
  geometry: {
    groups: Span[]; index: DrawIndex | null;
    getAttribute(name: string): { array: Float32Array; needsUpdate: boolean; count: number };
  };
};
type DrawPlan = {
  index: DrawIndex; spans: Span[]; snapshot: (Material | null)[];
};
const plans = new WeakMap<Layer["geometry"], DrawPlan>();

/**
 * Tile rows belonging to the same texture need only one draw. Reuse the base
 * sphere's index format and allocate 23.25 KiB once per detailed layer. Only
 * rebuild on actual material changes. Position and UV buffers are never copied.
 */
export function tileDrawPlan(group: Group) {
  const layer = group.children[1] as Layer | undefined;
  const source = (group.children[0] as Layer | undefined)?.geometry?.index;
  const geom = layer?.geometry;
  if (!geom || !layer?.visible || geom.index || geom.groups.length !== 2048 ||
      !Array.isArray(layer.material) || layer.material.length !== 2048 ||
      !(source?.array instanceof Uint16Array) || source.count !== 11904 ||
      source.count !== geom.getAttribute("position")?.count) return;
  let plan = plans.get(geom);
  if (!plan) {
    plan = { index: source.clone(), spans: [], snapshot: [] };
    plans.set(geom, plan);
  }
  const { index, spans, snapshot } = plan;
  let dirty = snapshot.length !== layer.material.length;
  for (let i = 0; i < layer.material.length; i++) {
    const m = layer.material[i];
    const shown = m?.visible && m.map ? m : null;
    if (shown !== snapshot[i]) {
      snapshot[i] = shown;
      dirty = true;
    }
  }
  if (dirty) {
    const byMaterial = new Map<Material, Span>();
    spans.length = 0;
    for (const face of geom.groups) {
      const material = snapshot[face.materialIndex];
      if (!material) continue;
      let span = byMaterial.get(material);
      if (!span) {
        span = { start: 0, count: 0, materialIndex: face.materialIndex };
        byMaterial.set(material, span);
        spans.push(span);
      }
      span.count += face.count;
    }
    let cursor = 0;
    for (const span of spans) { span.start = cursor; cursor += span.count; span.count = 0; }
    for (const face of geom.groups) {
      const material = snapshot[face.materialIndex];
      if (!material) continue;
      const span = byMaterial.get(material)!;
      let offset = span.start + span.count;
      for (let j = 0; j < face.count; j++) index.array[offset++] = face.start + j;
      span.count += face.count;
    }
    index.needsUpdate = true;
  }
  return plan;
}

/** Three releases the temporary GPU index along with the mesh's other buffers. */
export function disposeTileIndex(group: Group) {
  const geometry = (group.children[1] as Layer | undefined)?.geometry;
  const plan = geometry && plans.get(geometry);
  if (geometry && plan) {
    if (!geometry.index) geometry.index = plan.index;
    plans.delete(geometry);
  }
}

type NativeState = {
  geom: Layer["geometry"]; materials: Material[];
  tiles: Record<string, boolean>; faces: Record<number, number>;
};
type NativeAdapter = { state?: NativeState; SPHERE_SEGMENTS?: number; SPHERE_HORIZONTAL_SEGMENTS?: number };
export type EntryTile = {
  url: string; key: string; col: number; row: number; cols: number; rows: number; level: number; size: number;
};
export type PreparedTile = EntryTile & { texture: Texture; image: HTMLImageElement };

/** Only a fully uploaded tile can participate. Navigation never waits for decode or a GPU upload. */
export function uploadEntryTile(viewer: Viewer, tile: EntryTile, image: HTMLImageElement): PreparedTile | null {
  const gl = (viewer.renderer as unknown as { renderer?: { initTexture?(texture: Texture): void } }).renderer;
  if (!gl?.initTexture || hasAuraFramePressure(viewer) || image.naturalWidth !== tile.size ||
      image.naturalHeight !== tile.size || !image.complete) return null;
  const texture = utils.createTexture(image, tile.level > 0);
  try {
    gl.initTexture(texture);
    return { ...tile, texture, image };
  } catch {
    texture.dispose();
    return null;
  }
}

/**
 * PSV 5.14/5.15 creates a fresh, empty, non-indexed layer for the next panorama.
 * Install the already resident centre textures there, never on the outgoing layer.
 * Use the layer's own UVs (including pole offsets). No canvas, extra sphere or shader.
 */
export function seedEntryLayer(adapter: EquirectangularTilesAdapter, group: Group, tiles: PreparedTile[]) {
  if (!tiles.length) return;
  const native = adapter as unknown as NativeAdapter;
  const layer = group.children[1] as Layer | undefined;
  const geometry = layer?.geometry;
  const groups = geometry?.groups;
  const uv = geometry?.getAttribute?.("uv");
  const blank = layer?.material?.[0];
  if (!layer?.visible || !geometry || !groups || native.SPHERE_SEGMENTS !== 64 ||
      native.SPHERE_HORIZONTAL_SEGMENTS !== 32 || !native.state?.tiles || !native.state.faces ||
      groups.length !== 2048 || groups.length !== layer.material.length ||
      !blank?.clone || blank.map || !uv || !(uv.array instanceof Float32Array) ||
      uv.array.length !== 2 * (64 * 6 + 64 * 30 * 6)) return;

  const spans: Span[] = [];
  const materials: Material[] = [];
  const originalOrder = layer.renderOrder;
  // Validate all spans before transferring texture ownership to the native mesh.
  for (const tile of tiles) {
    const w = 64 / tile.cols, h = 32 / tile.rows;
    for (let y = tile.row * h; y < (tile.row + 1) * h; y++) {
      const i = y * 64 + tile.col * w;
      const first = groups[i], last = groups[i + w - 1];
      if (!first || !last || first.materialIndex !== i || last.materialIndex !== i + w - 1 ||
          first.count !== (y === 0 || y === 31 ? 3 : 6)) return;
      spans.push({ start: first.start, count: last.start + last.count - first.start, materialIndex: i });
    }
  }
  for (const tile of tiles) {
    const material = blank.clone();
    material.map = tile.texture;
    material.visible = false;
    materials.push(material);
    const w = 64 / tile.cols, h = 32 / tile.rows;
    for (let y = tile.row * h; y < (tile.row + 1) * h; y++) {
      const i = y * 64 + tile.col * w;
      layer.material.fill(material, i, i + w);
      const end = (groups[i + w - 1].start + groups[i + w - 1].count) * 2;
      for (let k = groups[i].start * 2; k < end; k += 2) {
        uv.array[k] = uv.array[k] * tile.cols - tile.col;
        uv.array[k + 1] = uv.array[k + 1] * tile.rows - (tile.rows - tile.row - 1);
      }
    }
  }
  uv.needsUpdate = true;
  layer.renderOrder = Math.max(originalOrder, group.children[0].renderOrder + 1);
  geometry.groups = spans;
  return {
    show(alpha: number) {
      for (const material of materials) {
        material.opacity = alpha;
        material.visible = alpha > 0;
      }
    },
    restore(completed: boolean) {
      geometry.groups = groups;
      layer.renderOrder = originalOrder;
      if (!completed) return; // PSV disposes every material of a cancelled mesh.
      const state = native.state;
      for (const material of materials) {
        material.opacity = 1;
        material.visible = true;
        material.transparent = false;
        material.depthTest = material.depthWrite = true;
      }
      // Native transition-done has just switched mesh and reset its loaded-face map.
      // Seed only that exact mesh so refresh never re-requests or downgrades these tiles.
      if (!state || state.geom !== geometry || state.materials !== layer.material) return;
      for (const tile of tiles) {
        state.tiles[tile.col + "x" + tile.row + "/" + tile.level] = true;
        const w = 64 / tile.cols, h = 32 / tile.rows;
        for (let y = tile.row * h; y < (tile.row + 1) * h; y++) {
          const start = y * 64 + tile.col * w;
          for (let i = start; i < start + w; i++) state.faces[groups[i].start] = tile.level;
        }
      }
    },
  };
}
