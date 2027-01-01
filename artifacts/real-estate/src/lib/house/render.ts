import { decode, layout } from "./net";
import { interior } from "./interior";
import * as T from "three";
import { chart, surfacePoint, type Atlas, type Patch } from "./atlas";
import { getAuraDeviceProfile } from "../auraPerformance";
import {
  area,
  camera,
  clamp,
  covers,
  metric,
  reliefMesh,
  roomDepth,
  space,
  type Camera,
  type Depth,
  type Level,
  type Space,
  type XY,
} from "./geometry";
import type { Plan, MapScene } from "../auraPlan";
import { openings, type Opening } from "./openings";
import { loadDepth, panorama } from "./media";

type Input = {
  passages?: unknown;
  atlases?: Record<string, Atlas>;
  container: HTMLDivElement;
  plan: Plan;
  scenes: MapScene[];
  levels: Level[];
  active: number;
  detail?: Record<string, string>;
  partners?: Record<string, number>;
  photos: boolean;
  test?: { id: number; data: Depth };
  onNavigate: (id: number) => void;
  report: (info: string) => void;
  fail: () => void;
};
type Job = {
  shape: ReturnType<typeof shell>;
  room: Space;
  scene: MapScene;
  depth?: string;
  group: T.Group;
  floor: T.Mesh;
  walls: T.Mesh;
  base: T.Material;
  material?: T.Material;
  source?: T.Texture;
};
function unpack(room: Space, payload: string, boundary?: Depth) {
  const d = boundary ? { ...boundary, meters: boundary.meters.slice() } : roomDepth(room, 256),
    bytes = atob(payload);
  if (bytes.length % 4 || bytes.length > d.meters.length * 4) throw Error("Invalid stereo data");
  for (let i = 0; i < bytes.length; i += 4) {
    const j = bytes.charCodeAt(i) * 256 + bytes.charCodeAt(i + 1);
    const meters = (bytes.charCodeAt(i + 2) * 256 + bytes.charCodeAt(i + 3)) / 1000;
    if (j < d.meters.length && meters > 0.15 && meters < d.meters[j]) d.meters[j] = meters;
  }
  return d;
}
const half = Math.PI / 2;
function triangles(position: number[], indices: number[]) {
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(position, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}
function shell(points: XY[], height: number, gaps: Opening[]) {
  const cut: number[] = [],
    cutIndices: number[] = [],
    cap: number[] = [],
    capIndices: number[] = [];
  const sill = Math.min(0.56, height * 0.23);
  const header = Math.min(2.12, height * 0.82);
  function quad(
    stream: number[],
    indices: number[],
    a: number,
    b: number,
    c: number,
    d: number,
    lo: number,
    hi: number,
  ) {
    const j = stream.length / 3;
    stream.push(a, lo, b, c, lo, d, c, hi, d, a, hi, b);
    indices.push(j, j + 1, j + 2, j, j + 2, j + 3);
  }
  const p = area(points) > 0 ? points : points.slice().reverse();
  const surface: number[] = [],
    sides: number[] = [],
    index: number[] = [],
    edges: number[] = [],
    trim: number[] = [];
  const fullPanels: number[] = [],
    cutPanels: number[] = [];
  const low: number[] = [],
    lower: number[] = [];
  for (let i = 0; i < p.length; i++) {
    const [x, z] = p[i],
      [u, v] = p[(i + 1) % p.length];
    surface.push(x, 0, z);
    quad(low, lower, x, z, u, v, -0.19, 0.009);
    const dx = u - x,
      dz = v - z,
      len = Math.hypot(dx, dz);
    if (len < 0.001) continue;
    // Project a confirmed shared opening onto both room boundaries. Never
    // cut the slab. Keep the lintel in the full-height view only.
    const project = ([a, b]: XY) =>
      Math.abs(dx * (b - z) - dz * (a - x)) <= 0.005 * len
        ? ((a - x) * dx + (b - z) * dz) / (len * len)
        : NaN;
    const spans = gaps
      .map(g => {
        const a = project(g.start),
          b = project(g.end);
        return { lo: Math.min(a, b), hi: Math.max(a, b) };
      })
      .filter(g => g.lo >= -0.0001 && g.hi <= 1.0001)
      .sort((a, b) => a.lo - b.lo);
    const panel = (lo: number, hi: number, door = false) => {
      if (hi - lo <= 0.00001) return;
      const a = x + dx * lo,
        b = z + dz * lo,
        c = x + dx * hi,
        d = z + dz * hi;
      fullPanels.push(i + 1);
      quad(sides, edges, a, b, c, d, door ? header : 0, height);
      if (door) return;
      trim.push(a, 0.018, b, c, 0.018, d);
      cutPanels.push(i + 1);
      quad(cut, cutIndices, a, b, c, d, 0, sill);
      const j = cap.length / 3,
        nx = (-0.055 * dz) / len,
        nz = (0.055 * dx) / len;
      cap.push(a, sill, b, c, sill, d, c + nx, sill, d + nz, a + nx, sill, b + nz);
      capIndices.push(j, j + 2, j + 1, j, j + 3, j + 2);
    };
    let cursor = 0;
    for (const { lo, hi } of spans) {
      panel(cursor, lo);
      panel(Math.max(cursor, lo), Math.min(1, hi), true);
      cursor = Math.max(cursor, hi);
    }
    panel(cursor, 1);
  }
  for (const [a, b, c] of T.ShapeUtils.triangulateShape(
    p.map(([x, z]) => new T.Vector2(x, z)),
    [],
  )) {
    const dir = (p[b][0] - p[a][0]) * (p[c][1] - p[a][1]) - (p[b][1] - p[a][1]) * (p[c][0] - p[a][0]);
    if (dir > 0) index.push(a, c, b);
    else index.push(a, b, c);
  }
  function wallMesh(points: number[], index: number[]) {
    const geometry = triangles(points, index);
    // Baked shading for the architectural view, with no shadow maps.
    const shades = new Float32Array(points.length);
    for (let i = 0; i < points.length; i += 3) {
      const value = points[i + 1] < 0.01 ? 0.66 : 1;
      shades[i] = shades[i + 1] = shades[i + 2] = value;
    }
    geometry.setAttribute("color", new T.BufferAttribute(shades, 3));
    return geometry;
  }
  const line = new T.BufferGeometry();
  line.setAttribute("position", new T.Float32BufferAttribute(trim, 3));
  const full = wallMesh(sides, edges),
    cropped = wallMesh(cut, cutIndices);
  full.userData.panels = fullPanels;
  cropped.userData.panels = cutPanels;
  return {
    base: triangles(surface, index),
    sides: full,
    cut: cropped,
    cap: triangles(cap, capIndices),
    plinth: triangles(low, lower),
    trim: line,
  };
}
// Project the panorama per fragment. Interpolating spherical UVs at quad
// corners would smear the wrap seam and turn straight features into curves.
// Preserve millimetres without float-texture extensions, and suppress the
// second projection of measured foreground on geometry hidden behind it.
function rangeTexture(depth: Depth, width: number) {
  const w = Math.min(width, depth.width),
    h = w / 2,
    bytes = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v =
        depth.meters[
          Math.floor(((y + 0.5) * depth.height) / h) * depth.width + Math.floor(((x + 0.5) * depth.width) / w)
        ];
      const n = Math.round(v * 1000),
        pos = 4 * (y * w + x);
      bytes[pos] = n >>> 8;
      bytes[pos + 1] = n & 255;
      bytes[pos + 3] = 255;
    }
  const tex = new T.DataTexture(bytes, w, h, T.RGBAFormat);
  tex.wrapS = T.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}
// A raised piece of furniture hides pixels in its source panorama. Fill
// newly exposed areas from the nearest unoccluded samples on the same
// surface, rather than drawing a second copy on the wall or floor.
function background(room: Space, photo: HTMLCanvasElement, depth: Depth, boundary?: Depth) {
  const w = 256,
    h = 128,
    N = w * h,
    base = boundary ?? roomDepth(room, w);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(photo, 0, 0, w, h);
  const rgb = ctx.getImageData(0, 0, w, h).data;
  canvas.width = canvas.height = 1;
  const data = new Uint8Array(rgb),
    label = new Int8Array(N),
    holes = new Uint8Array(N);
  const fallback = new Float32Array(8);
  for (let y = 0; y < h; y++) {
    const dy = Math.sin((0.5 - (y + 0.5) / h) * Math.PI);
    for (let x = 0; x < w; x++) {
      const i = y * w + x,
        d = base.meters[i],
        floor = room.camera.y + d * dy < 0.013;
      const t =
        depth.meters[
          Math.floor(((y + 0.5) * depth.height) / h) * depth.width + Math.floor(((x + 0.5) * depth.width) / w)
        ];
      const kind = Number(floor);
      label[i] = kind;
      if (t > 0 && t < d - 0.085) {
        holes[i] = 1;
        continue;
      }
      for (let k = 0; k < 3; k++) fallback[4 * kind + k] += rgb[4 * i + k];
      fallback[4 * kind + 3]++;
    }
  }
  // Remove a one-texel halo of duplicated foreground colour where
  // the projected photograph is sharper than the angular depth grid.
  const measured = holes.slice();
  for (let i = w; i < N - w; i++) {
    const x = i % w;
    for (const j of [x ? i - 1 : i + w - 1, x === w - 1 ? i - w + 1 : i + 1, i - w, i + w])
      if (measured[j] && label[i] === label[j]) holes[i] = 1;
  }
  const dirs = [1, -1, w, -w, w + 1, w - 1, 1 - w, -1 - w];
  for (let i = w; i < N - w; i++) {
    if (!holes[i]) continue;
    let sum = 0,
      r = 0,
      g = 0,
      b = 0;
    const surface = label[i],
      x = i % w;
    for (const step of dirs) {
      const dx =
        step === 1 || step === w + 1 || step === 1 - w
          ? 1
          : step === -1 || step === w - 1 || step === -w - 1
            ? -1
            : 0;
      for (let d = 1; d <= 68; d++) {
        const j = i + step * d + (x + d * dx < 0 ? w : x + d * dx >= w ? -w : 0);
        if (j < w || j >= N - w || label[j] !== surface) break;
        if (holes[j] || holes[j - 1] || holes[j + 1] || holes[j - w] || holes[j + w]) continue;
        const weight = 1 / (d * d + 10);
        sum += weight;
        r += rgb[4 * j] * weight;
        g += rgb[4 * j + 1] * weight;
        b += rgb[4 * j + 2] * weight;
        break;
      }
    }
    const scale = surface ? 0.91 : 0.95;
    for (let k = 0; k < 3; k++)
      data[4 * i + k] = Math.round(
        scale *
          (sum
            ? (k === 0 ? r : k === 1 ? g : b) / sum
            : fallback[4 * surface + k] / Math.max(1, fallback[4 * surface + 3])),
      );
  }
  // Diffuse directional seams only in areas the source cannot see.
  // Floor and wall colours stay separate, even around the wrap seam.
  const tmp = data.slice();
  for (let pass = 0; pass < 6; pass++) {
    for (let i = w; i < N - w; i++) {
      if (!holes[i]) continue;
      const x = i % w,
        left = x ? i - 1 : i + w - 1,
        right = x === w - 1 ? i - w + 1 : i + 1;
      for (let k = 0; k < 3; k++) {
        let sum = 2 * data[4 * i + k],
          weight = 2;
        for (const j of [left, right, i - w, i + w]) {
          if (label[j] !== label[i] || !holes[j]) continue;
          sum += data[4 * j + k];
          weight++;
        }
        tmp[4 * i + k] = Math.round(sum / weight);
      }
    }
    data.set(tmp);
  }
  for (let i = 0; i < N; i++) data[4 * i + 3] = measured[i] ? 255 : holes[i] ? 172 : 0;
  const tex = new T.DataTexture(data, w, h, T.RGBAFormat);
  tex.colorSpace = T.SRGBColorSpace;
  tex.minFilter = tex.magFilter = T.LinearFilter;
  tex.wrapS = T.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

function surfaceMaterial(
  c: Camera,
  map: T.Texture,
  range: T.Texture,
  height: number,
  both = false,
  shaded = false,
) {
  return new T.ShaderMaterial({
    side: both ? T.DoubleSide : T.FrontSide,
    uniforms: {
      pano: { value: map },
      fill: { value: map },
      radial: { value: range },
      altMap: { value: map },
      altRange: { value: range },
      altEye: { value: new T.Vector3() },
      altHeading: { value: 0 },
      useAlt: { value: false },
      isShell: { value: !both },
      height: { value: height },
      eye: { value: new T.Vector3(c.x, c.y, c.z) },
      heading: { value: c.offset },
    },
    vertexShader: `varying vec3 pos;
    ${shaded ? "attribute float shade;" : ""}
    varying float lightness;
    void main(){lightness=${shaded ? "shade" : "1."};pos=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `varying float lightness; uniform sampler2D altMap; uniform sampler2D altRange;
    uniform vec3 altEye; uniform float altHeading; uniform bool useAlt;
    uniform sampler2D pano; uniform sampler2D fill; uniform sampler2D radial; uniform bool isShell; uniform float heading; uniform float height; uniform vec3 eye; varying vec3 pos;
    void main(){
     vec3 d=pos-eye;
     float yaw=atan(d.x,-d.z)-heading;
     vec2 uv=vec2(fract(.5+yaw/6.28318530718),.5-atan(d.y,length(d.xz))/3.14159265359);
     // Derivatives wrap at the equirectangular seam.
     vec2 dx=dFdx(uv),dy=dFdy(uv);
     dx.x-=floor(dx.x+.5);dy.x-=floor(dy.x+.5);
     vec3 c=textureGrad(pano,uv,dx,dy).rgb;
     if(isShell){
      vec2 packDepth=texture2D(radial,uv).rg;
      float depth=dot(packDepth,vec2(65280.,255.))*.001;
      float mask=step(.02,depth)*smoothstep(.055+.018*depth,.14+.022*depth,length(d)-depth);
      vec4 base=texture2D(fill,uv);
      mask=max(mask,smoothstep(.42,.93,base.a)*step(.02,depth));
      c=mix(c,base.rgb,mask);
      // Use the registered second photograph only where its own range
      // image confirms visibility. Prefer a single source at hard edges.
      if(useAlt){
       vec3 a=pos-altEye;
       vec2 v=vec2(fract(.5+(atan(a.x,-a.z)-altHeading)/6.28318530718),
                   .5-atan(a.y,length(a.xz))/3.14159265359);
       vec2 gx=dFdx(v),gy=dFdy(v);
       gx.x-=floor(gx.x+.5);gy.x-=floor(gy.x+.5);
       vec3 other=textureGrad(altMap,v,gx,gy).rgb;
       float z=dot(texture2D(altRange,v).rg,vec2(65280.,255.))*.001;
       float vis=step(.01,z)*(1.-smoothstep(.04+.016*z,.13+.025*z,length(a)-z));
       vec3 normal=normalize(cross(dFdx(pos),dFdy(pos)));
       float face=abs(dot(normal,normalize(a)));
       float gain=face-abs(dot(normal,normalize(d)));
       float agree=1.-smoothstep(.045,.24,length(c-other));
       c=mix(c,other,vis*smoothstep(.15,.4,face)*agree*max(mask,smoothstep(.24,.47,gain)));
      }
      c=mix(c,vec3(.68,.65,.60),smoothstep(height-.045,height-.018,pos.y));
     }
     c*=lightness;
     float ao=.81+.19*smoothstep(0.,.16,pos.y);
     gl_FragColor=vec4(c*mix(ao,1.,step(pos.y,.001)),1.);
     #include <colorspace_fragment>
    }`,
  });
}

async function readAtlas(asset: Atlas, budget: number) {
  const el = new Image();
  el.src =
    (asset.v === 2 && asset.image.startsWith("/9j/")
      ? "data:image/jpeg;base64,"
      : "data:image/webp;base64,") + asset.image;
  await el.decode();
  if (el.naturalWidth !== asset.size || el.naturalHeight !== asset.size)
    throw Error("Përmasat e teksturës nuk përputhen.");
  if (asset.size <= budget) return el;
  // Cap GPU allocation independently of the offline atlas resolution.
  const reduced = document.createElement("canvas");
  reduced.width = reduced.height = budget;
  const ctx = reduced.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(el, 0, 0, budget, budget);
  return reduced;
}
function decodeMesh(
  encoded: string,
  planes: Patch[],
  room: Space,
  size: number,
  behind?: Atlas["wallTiles"],
) {
  const mesh = decode(room, encoded),
    { tiles, patches, planes: shell } = layout(room, mesh, size);
  for (const [i, p] of shell.entries()) planes[i] = p;
  const positions: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  const following = new Map<number, number>();
  if (Array.isArray(behind) && behind.length <= tiles.length) {
    for (const pair of behind) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [tile, wall] = pair;
      if (
        Number.isInteger(tile) &&
        tile >= 0 &&
        tile < tiles.length &&
        Number.isInteger(wall) &&
        wall >= 0 &&
        wall < room.walls.length
      )
        following.set(tile, wall);
    }
  }
  const sides = new Map<number, number[]>();
  const seen = new Uint32Array(mesh.xyz.length),
    ids = new Uint32Array(mesh.xyz.length);
  for (const [i, t] of tiles.entries()) {
    const p = patches[i];
    const wall = following.get(i);
    let target = indices;
    if (wall !== undefined) {
      if (!sides.has(wall)) sides.set(wall, []);
      target = sides.get(wall)!;
    }
    const vertex = (k: number) => {
      if (seen[k] === i + 1) return ids[k];
      seen[k] = i + 1;
      ids[k] = positions.length / 3;
      const pt = mesh.xyz[k];
      positions.push(pt[0], pt[1], pt[2]);
      uv.push((p.px + ((pt[t.u] - t.x) * p.sw) / t.w) / size, (p.py + ((pt[t.v] - t.y) * p.sh) / t.h) / size);
      return ids[k];
    };
    for (const q of t.faces) {
      const [a, b, c, d] = mesh.faces[q].idx;
      const dist = (i: number, j: number) =>
        mesh.xyz[i].reduce((s, x, l) => s + (x - mesh.xyz[j][l]) ** 2, 0);
      const v0 = vertex(a),
        v1 = vertex(b),
        v2 = vertex(c),
        v3 = vertex(d);
      if (dist(a, c) <= dist(b, d)) target.push(v0, v1, v2, v0, v2, v3);
      else target.push(v0, v1, v3, v1, v2, v3);
    }
  }
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  g.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
  // All surfaces still use a single draw call. Only update the small
  // suffix of the index buffer when a supporting wall changes side.
  const first = indices.length;
  const movable = Array.from(sides, ([id, list]) => {
    const [x, z] = room.walls[id],
      [u, v] = room.walls[(id + 1) % room.walls.length];
    for (const index of list) indices.push(index);
    return { x: z - v, z: u - x, visible: true, list };
  });
  g.setIndex(indices);
  if (movable.length) {
    const buffer = g.getIndex()!;
    g.userData.cutAttached = (x: number, z: number) => {
      let changed = false;
      for (const part of movable) {
        const next = part.x * x + part.z * z > 0;
        if (next !== part.visible) changed = true;
        part.visible = next;
      }
      if (!changed) return;
      let count = first;
      for (const part of movable)
        if (part.visible) {
          buffer.array.set(part.list, count);
          count += part.list.length;
        }
      g.setDrawRange(0, count);
      if (count > first) {
        buffer.clearUpdateRanges();
        buffer.addUpdateRange(first, count - first);
        buffer.needsUpdate = true;
      }
    };
  }
  return g;
}
function bindAtlas(job: Job, asset: Atlas) {
  const planes = chart(job.room, asset.blocks, asset.size);
  const mesh = asset.mesh ? decodeMesh(asset.mesh, planes, job.room, asset.size, asset.wallTiles) : undefined;
  const uv = (r: Patch, u: number, v: number) => [
    (r.px + r.sw * u) / asset.size,
    (r.py + r.sh * v) / asset.size,
  ];
  for (const geometry of [job.shape.base, job.shape.sides, job.shape.cut]) {
    const points = geometry.getAttribute("position");
    const coords: number[] = [];
    for (let i = 0; i < points.count; i++) {
      const plane = planes[geometry === job.shape.base ? 0 : geometry.userData.panels[Math.floor(i / 4)]];
      const x = points.getX(i) - plane.x,
        z = points.getZ(i) - plane.z;
      coords.push(
        ...uv(
          plane,
          (x * plane.ux + z * plane.uz) / plane.w,
          (plane.horizontal ? z : points.getY(i)) / plane.h,
        ),
      );
    }
    geometry.setAttribute("uv", new T.Float32BufferAttribute(coords, 2));
  }
  if (mesh) return mesh;
  if (asset.relief) {
    const { w, h, data } = asset.relief,
      raw = atob(data),
      p = planes[0];
    const positions: number[] = [],
      tex: number[] = [],
      indices: number[] = [];
    const vertices = new Int32Array(w * h).fill(-1);
    function vertex(i: number) {
      if (vertices[i] >= 0) return vertices[i];
      const u = (i % w) / (w - 1),
        v = Math.floor(i / w) / (h - 1);
      vertices[i] = positions.length / 3;
      positions.push(
        p.x + p.w * u,
        Math.max(0.002, Math.min(job.room.height, raw.charCodeAt(i) * 0.01)),
        p.z + p.h * v,
      );
      tex.push(...uv(p, u, v));
      return vertices[i];
    }
    for (let j = 0; j < h - 1; j++)
      for (let i = 0; i < w - 1; i++) {
        const k = j * w + i;
        if (!(
          raw.charCodeAt(k) ||
          raw.charCodeAt(k + 1) ||
          raw.charCodeAt(k + w) ||
          raw.charCodeAt(k + w + 1)
        ))
          continue;
        const a = vertex(k),
          b = vertex(k + 1),
          c = vertex(k + w),
          d = vertex(k + w + 1);
        if (
          Math.abs(raw.charCodeAt(k) - raw.charCodeAt(k + w + 1)) <=
          Math.abs(raw.charCodeAt(k + 1) - raw.charCodeAt(k + w))
        )
          indices.push(a, d, b, a, c, d);
        else indices.push(a, c, b, b, c, d);
      }
    if (!indices.length) return;
    const buffer = triangles(positions, indices);
    buffer.setAttribute("uv", new T.Float32BufferAttribute(tex, 2));
    return buffer;
  }
  if (!asset.blocks.length) return;
  const pos: number[] = [],
    coords: number[] = [],
    index: number[] = [];
  for (const r of planes.slice(1 + job.room.walls.length)) {
    const j = pos.length / 3;
    // Subdivide the fillet only, with identical seam vertices on adjacent
    // patches. Flat panels keep their two triangles.
    const b = r.block;
    // A wall-mounted panel is only visible from the room side when
    // viewing through a culled wall. Its reverse must not float in mid-air.
    if (
      b &&
      b[5] > 0.35 &&
      b[2] - b[0] < 0.12 &&
      b[3] - b[1] > 0.45 &&
      b[4] - b[5] > 0.32 &&
      (b[8] === 8 || b[8] === 2) &&
      1 << r.side! !== b[8]
    )
      continue;
    const radius = b ? Math.min(b[6], (b[2] - b[0]) / 2, (b[3] - b[1]) / 2, (b[4] - b[5]) / 2) : 0;
    function axis(len: number) {
      if (!radius) return [0, 1];
      const d = radius / len;
      return [0, d / 2, d, 1 - d, 1 - d / 2, 1].filter((n, i, a) => !i || n - a[i - 1] > 0.000001);
    }
    const us = axis(r.w),
      vs = axis(r.h);
    for (const v of vs)
      for (const u of us) {
        const pt = surfacePoint(r, u, v);
        pos.push(pt.x, pt.y, pt.z);
        coords.push(...uv(r, u, v));
      }
    for (let y = 0; y < vs.length - 1; y++)
      for (let x = 0; x < us.length - 1; x++) {
        const a = j + y * us.length + x,
          d = a + us.length;
        if (r.horizontal) index.push(a, d + 1, a + 1, a, d, d + 1);
        else index.push(a, a + 1, d + 1, a, d + 1, d);
      }
  }
  const g = triangles(pos, index);
  g.setAttribute("uv", new T.Float32BufferAttribute(coords, 2));
  return g;
}
export function renderHouse(input: Input) {
  const { container, levels, scenes, plan, active, report, onNavigate } = input;
  const profile = getAuraDeviceProfile();
  const small = profile.isLowMemory || profile.isMobile;
  const low = profile.isSlowConnection || profile.isLowMemory;
  const abort = new AbortController(),
    signal = abort.signal;
  const canvas = document.createElement("canvas");
  const renderer = new T.WebGLRenderer({
    canvas,
    alpha: true,
    antialias: !small,
    powerPreference: "low-power",
    preserveDrawingBuffer: false,
  });
  const scene = new T.Scene(),
    view = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 5000);
  renderer.setClearColor(0x000000, 0);
  container.prepend(canvas);
  const owned = new Set<{ dispose: () => void }>(),
    listeners: Array<() => void> = [];
  const keep = <A extends { dispose: () => void }>(x: A) => {
    owned.add(x);
    return x;
  };
  function listen(target: EventTarget, event: string, fn: EventListener, opts?: AddEventListenerOptions) {
    target.addEventListener(event, fn, opts);
    listeners.push(() => target.removeEventListener(event, fn, opts));
  }
  let frame = 0,
    ro: ResizeObserver | undefined;
  function destroy() {
    if (signal.aborted) return;
    abort.abort();
    cancelAnimationFrame(frame);
    ro?.disconnect();
    listeners.forEach(f => f());
    for (const o of owned) o.dispose();
    owned.clear();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  }
  try {
    const places = new Map<number, T.Vector3>(),
      jobs: Job[] = [],
      targets: T.Mesh[] = [];
    const light = new T.DirectionalLight(0xfff1dd, 2.1);
    light.position.set(-5, 10, 7);
    scene.add(light, new T.HemisphereLight(0xfff9f0, 0xc0d6ef, 1.66));
    const slab = keep(new T.MeshLambertMaterial({ color: 0x5e5850, side: T.DoubleSide }));
    const white = keep(new T.MeshLambertMaterial({ color: 0xeee7da, vertexColors: true }));
    const gold = keep(new T.LineBasicMaterial({ color: 0x665a48 }));
    const rim = keep(new T.MeshBasicMaterial({ color: 0x41525a, side: T.DoubleSide }));
    const slices: { walls: T.Mesh; full: T.BufferGeometry; cut: T.BufferGeometry; top: T.Mesh }[] = [];
    const details: T.Mesh[] = [];
    const cutAttached: Array<(x: number, z: number) => void> = [];
    let photos = input.photos,
      started = false,
      short = false;
    let resume: (() => void) | undefined;
    const waitForPhotos = () =>
      new Promise<void>(resolve => {
        if (photos || signal.aborted) return resolve();
        resume = () => {
          signal.removeEventListener("abort", resume!);
          resume = undefined;
          resolve();
        };
        signal.addEventListener("abort", resume, { once: true });
      });
    let levelY = 0;
    for (const l of levels) {
      const doors = input.detail ? openings(l, plan, scenes, input.passages) : [];
      const group = new T.Group();
      group.position.y = levelY;
      scene.add(group);
      levelY += l.height + Math.max(l.width * 0.155, 1.8);
      for (const room of l.rooms) {
        const source = scenes.find(s => s.id === room.scene);
        if (!source) continue;
        const shape = shell(
          room.polygon.map(p => metric(p, l)),
          l.height,
          doors.filter(o => o.a === room.scene || o.b === room.scene),
        );
        Object.values(shape).forEach(keep);
        const pin = plan.pins[active];
        const highlighted = pin?.floor === l.floor && covers(room.polygon, pin.x, pin.y);
        const base = keep(
          new T.MeshLambertMaterial({
            color: highlighted ? 0xf2cf91 : [0xe6d9bf, 0xd6c7af, 0xe4dfd4, 0xc3cfcb][jobs.length % 4],
          }),
        );
        const floor: T.Mesh = new T.Mesh(shape.base, base),
          walls: T.Mesh = new T.Mesh(shape.sides, white);
        const edge = new T.LineSegments(shape.trim, gold);
        const top = new T.Mesh(shape.cap, rim);
        top.visible = false;
        slices.push({ walls, full: shape.sides, cut: shape.cut, top });
        group.add(floor, walls, new T.Mesh(shape.plinth, slab), edge, top);
        for (const m of [floor, walls]) {
          m.userData.scene = room.scene;
          targets.push(m);
        }
        const spaceData = space(plan, l, room, source);
        if (spaceData)
          jobs.push({ shape, room: spaceData, scene: source, depth: room.depth, group, floor, walls, base });
      }
      for (const s of scenes) {
        const p = plan.pins[s.id];
        if (!p || p.floor !== l.floor || !l.rooms.some(r => covers(r.polygon, p.x, p.y))) continue;
        const [x, z] = metric([p.x, p.y], l);
        places.set(s.id, new T.Vector3(x, group.position.y + 0.15, z));
      }
    }
    const box = new T.Box3().setFromObject(scene);
    if (box.isEmpty()) throw Error("empty");
    const center = box.getCenter(new T.Vector3()),
      size = box.getSize(new T.Vector3());
    const radius = Math.max(1, size.length() / 2);
    const target = center.clone();
    const wide = levels.some(l =>
      l.rooms.some(
        r =>
          input.atlases?.[r.scene]?.mesh ||
          input.atlases?.[r.scene]?.relief ||
          input.atlases?.[r.scene]?.refineSurfaces === true,
      ),
    );
    const initialAngle = wide
      ? -0.4
      : levels.some(l => l.rooms.some(r => input.atlases?.[r.scene]?.v === 2))
        ? -2.12
        : -0.56;
    let angle = initialAngle,
      elev = 0.82,
      zoom = 1,
      width = 0,
      height = 0,
      fit = 1;
    const scratch = new T.Vector3();
    function paint() {
      frame = 0;
      if (signal.aborted || !width || !height) return;
      try {
        const top = fit / zoom,
          side = (top * width) / height;
        view.top = top;
        view.bottom = -top;
        view.left = -side;
        view.right = side;
        view.position
          .set(Math.sin(angle) * Math.cos(elev), Math.sin(elev), Math.cos(elev) * Math.cos(angle))
          .multiplyScalar(radius * 3.1 + 1)
          .add(target);
        view.far = radius * 10 + 30;
        view.lookAt(target);
        view.updateProjectionMatrix();
        view.updateMatrixWorld();
        if (cutAttached.length) for (const update of cutAttached) update(Math.sin(angle), Math.cos(angle));
        renderer.render(scene, view);
      } catch {
        input.fail();
      }
    }
    function draw() {
      if (!frame && !signal.aborted) frame = requestAnimationFrame(paint);
    }
    function resize() {
      width = container.clientWidth;
      height = container.clientHeight;
      if (!width || !height) return;
      fit =
        1.04 *
        Math.max(
          (Math.hypot(size.x, size.z) * 0.77 + size.y * 0.75) / 2,
          (Math.hypot(size.x, size.z) * height) / (width * 2),
          0.8,
        );
      renderer.setPixelRatio(
        Math.min(
          window.devicePixelRatio || 1,
          small ? 1.25 : 1.8,
          Math.sqrt((small ? 1.3e6 : 3e6) / (width * height)),
        ),
      );
      renderer.setSize(width, height, false);
      draw();
    }
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(resize);
      ro.observe(container);
    }
    listen(window, "resize", resize);
    listen(canvas, "webglcontextlost", ev => {
      ev.preventDefault();
      if (!signal.aborted) input.fail();
    });
    resize();
    const scale = (m: number) => {
      zoom = clamp(zoom * m, 0.52, 5);
      draw();
    };
    function rotate(dx: number, dy: number) {
      angle -= dx * 0.009;
      elev = clamp(elev + dy * 0.008, 0.18, half - 0.0001);
      draw();
    }
    function pan(dx: number, dy: number) {
      const step = (2 * fit) / (zoom * height);
      target.addScaledVector(scratch.setFromMatrixColumn(view.matrixWorld, 0), -dx * step);
      target.addScaledVector(scratch.setFromMatrixColumn(view.matrixWorld, 1), dy * step);
      target
        .sub(center)
        .clampLength(0, radius * 1.05)
        .add(center);
      draw();
    }
    function reset(top = false) {
      target.copy(center);
      angle = top ? 0 : initialAngle;
      elev = top ? half - 0.0001 : 0.82;
      zoom = 1;
      draw();
    }
    type P = { x: number; y: number };
    const pointers = new Map<number, P>();
    let last: P = { x: 0, y: 0 },
      origin = last,
      span = 0,
      moved = false;
    const distance = () => {
      const [a, b] = Array.from(pointers.values());
      return b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    };
    const mid = () => {
      const [a, b] = Array.from(pointers.values());
      return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a;
    };
    listen(canvas, "pointerdown", event => {
      const e = event as PointerEvent;
      if (pointers.size >= 2) return;
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      last = mid();
      origin = last;
      moved = pointers.size > 1;
      span = distance();
    });
    listen(canvas, "pointermove", event => {
      const e = event as PointerEvent;
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const next = mid();
      if (!moved && Math.hypot(next.x - origin.x, next.y - origin.y) < 5) return;
      moved = true;
      const dx = next.x - last.x,
        dy = next.y - last.y;
      if (pointers.size > 1) {
        const len = distance();
        if (span > 3 && len > 3) scale(len / span);
        span = len;
        pan(dx, dy);
      } else if (e.shiftKey || e.buttons === 2) pan(dx, dy);
      else rotate(dx, dy);
      last = next;
    });
    // One perspective snapshot per explicit tap. Reuse the loaded panorama
    // and WebGL context. Nothing extra runs on the frame loop while orbiting.
    type Inspector = { canvas: HTMLCanvasElement; result: (id: number | null) => void };
    let inspector: Inspector | undefined;
    let inspectSeq = 0;
    let inspectLoad: AbortController | undefined, lastPhoto: { id: number; tex: T.Texture } | undefined;
    signal.addEventListener("abort", () => inspectLoad?.abort(), { once: true });
    const inspect = (options?: Inspector) => {
      inspectSeq++;
      inspectLoad?.abort();
      inspector = options;
    };
    function createLens() {
      const material = keep(
        new T.ShaderMaterial({
          depthTest: false,
          depthWrite: false,
          uniforms: {
            pano: { value: null as T.Texture | null },
            forward: { value: new T.Vector3() },
            right: { value: new T.Vector3() },
            upward: { value: new T.Vector3() },
          },
          vertexShader: `varying vec2 plane;
         void main(){plane=position.xy;gl_Position=vec4(position.xy,0.,1.);}`,
          fragmentShader: `varying vec2 plane;
         uniform sampler2D pano;uniform vec3 forward;uniform vec3 right;uniform vec3 upward;
         void main(){
           vec3 ray=forward+.68*(plane.x*right+plane.y*upward*(2./3.));
           vec2 uv=vec2(fract(.5+atan(ray.x,-ray.z)/6.28318530718),.5-atan(ray.y,length(ray.xz))/3.14159265359);
           vec2 dx=dFdx(uv),dy=dFdy(uv);
           dx.x-=floor(dx.x+.5);dy.x-=floor(dy.x+.5);
           gl_FragColor=vec4(textureGrad(pano,uv,dx,dy).rgb,1.);
           #include <colorspace_fragment>
         }`,
        }),
      );
      const quad = new T.Mesh(keep(new T.PlaneGeometry(2, 2)), material);
      quad.frustumCulled = false;
      return quad;
    }
    let lens: ReturnType<typeof createLens> | undefined;
    function snapshot(
      id: number,
      point: T.Vector3,
      destination: HTMLCanvasElement,
      registered?: { camera: Camera; tex: T.Texture },
    ) {
      const job = jobs.find(j => j.scene.id === id);
      const tex = registered?.tex ?? job?.source;
      if (!job || !tex || !photos || signal.aborted) return false;
      const c = registered?.camera ?? job.room.camera,
        local = job.group.worldToLocal(point.clone());
      const dx = local.x - c.x,
        dz = local.z - c.z;
      const yaw = Math.atan2(dx, -dz) - c.offset,
        pitch = Math.atan2(local.y - c.y, Math.hypot(dx, dz));
      const unit = Math.floor(Math.min(canvas.width / 3, canvas.height / 2, small ? 144 : 224));
      const out = destination.getContext("2d");
      if (!out || unit < 1) return false;
      const quad = lens ?? (lens = createLens()),
        uniforms = quad.material.uniforms;
      uniforms.pano.value = tex;
      const right = uniforms.right.value.set(Math.cos(yaw), 0, Math.sin(yaw));
      const forward = uniforms.forward.value.set(
        Math.sin(yaw) * Math.cos(pitch),
        Math.sin(pitch),
        -Math.cos(yaw) * Math.cos(pitch),
      );
      uniforms.upward.value.crossVectors(right, forward);
      const px = renderer.getPixelRatio();
      const saved = renderer.getViewport(new T.Vector4());
      try {
        destination.width = 3 * unit;
        destination.height = 2 * unit;
        renderer.setViewport(0, 0, (3 * unit) / px, (2 * unit) / px);
        renderer.render(quad, view);
        out.drawImage(canvas, 0, canvas.height - 2 * unit, 3 * unit, 2 * unit, 0, 0, 3 * unit, 2 * unit);
        return true;
      } finally {
        renderer.setViewport(saved);
        renderer.render(scene, view);
      }
    }
    const up = (event: Event) => {
      const e = event as PointerEvent;
      if (!pointers.delete(e.pointerId)) return;
      if (pointers.size) {
        last = mid();
        moved = true;
        return;
      }
      if (
        moved ||
        e.type !== "pointerup" ||
        e.button !== 0 ||
        Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 6
      )
        return;
      const r = canvas.getBoundingClientRect();
      const cast = new T.Raycaster();
      cast.setFromCamera(
        new T.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - (2 * (e.clientY - r.top)) / r.height),
        view,
      );
      const hit = cast.intersectObjects(targets, false).find(h => h.object.visible);
      if (!hit) return;
      const id = hit.object.userData.scene as number;
      if (inspector && photos && input.atlases?.[id]?.v === 2) {
        const target = inspector,
          seq = ++inspectSeq;
        const job = jobs.find(j => j.scene.id === id);
        if (!job) return;
        // Rank cameras only on explicit taps. Prefer a front-facing view
        // whose line of sight reaches the object before any other surface.
        const level = levels.find(l => l.floor === plan.pins[id]?.floor);
        if (!level) return;
        const candidates: { scene: MapScene; c: Camera; rank: number; eye: T.Vector3; distance: number }[] =
          [];
        for (const scene of scenes) {
          const c = camera(plan, level, scene);
          if (!c || !covers(job.room.walls, c.x, c.z)) continue;
          const eye = job.group.localToWorld(new T.Vector3(c.x, c.y, c.z));
          const vec = eye.clone().sub(hit.point);
          const distance = vec.length();
          const facing = hit.face?.normal.dot(vec.normalize()) ?? 1;
          if (facing > 0.015)
            candidates.push({ scene, c, rank: (0.35 + facing) / (0.5 + distance), eye, distance });
        }
        const surfaces = targets.filter(m => m.visible && m.userData.scene === id);
        const choice =
          candidates
            .sort((a, b) => b.rank - a.rank)
            .slice(0, 6)
            .find(({ eye, distance }) => {
              const line = new T.Raycaster(
                eye,
                hit.point.clone().sub(eye).normalize(),
                0.01,
                distance - 0.06,
              );
              return !line.intersectObjects(surfaces, false).length;
            }) ?? candidates[0];
        const viewScene = choice?.scene ?? job.scene;
        inspectLoad?.abort();
        const ctrl = (inspectLoad = new AbortController());
        void (async () => {
          if (lastPhoto?.id !== viewScene.id) {
            const img = await panorama(viewScene, low ? 768 : 1536, ctrl.signal);
            if (signal.aborted || seq !== inspectSeq) return;
            if (lastPhoto) {
              lastPhoto.tex.dispose();
              owned.delete(lastPhoto.tex);
            }
            const tex = keep(new T.CanvasTexture(img));
            tex.colorSpace = T.SRGBColorSpace;
            tex.flipY = false;
            tex.wrapS = T.RepeatWrapping;
            lastPhoto = { id: viewScene.id, tex };
          }
          if (photos && seq === inspectSeq)
            target.result(
              snapshot(id, hit.point, target.canvas, {
                camera: choice?.c ?? job.room.camera,
                tex: lastPhoto.tex,
              })
                ? viewScene.id
                : null,
            );
        })().catch(() => {
          if (!signal.aborted && seq === inspectSeq) target.result(null);
        });
        return;
      }
      if (inspector && photos) {
        inspectLoad?.abort();
        inspectSeq++;
        let found = false;
        try {
          found = snapshot(id, hit.point, inspector.canvas);
        } catch {
          /* Continue to support orbit and navigation. */
        }
        inspector.result(found ? id : null);
        return;
      }
      const l = levels.find(t => t.floor === plan.pins[id]?.floor);
      const room = l?.rooms.find(r => r.scene === id);
      let nearest = id,
        min = Infinity;
      if (l && room)
        for (const [key, v] of places) {
          const p = plan.pins[key];
          if (p.floor !== l.floor || !covers(room.polygon, p.x, p.y)) continue;
          const d = (v.x - hit.point.x) ** 2 + (v.z - hit.point.z) ** 2;
          if (d < min) {
            min = d;
            nearest = key;
          }
        }
      if (nearest) onNavigate(nearest);
    };
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) listen(canvas, ev, up);
    listen(canvas, "contextmenu", e => e.preventDefault());
    listen(
      canvas,
      "wheel",
      ev => {
        const e = ev as WheelEvent;
        e.preventDefault();
        e.stopPropagation();
        scale(Math.exp(clamp(-e.deltaY * (e.deltaMode === 0 ? 0.0016 : 0.04), -0.5, 0.5)));
      },
      { passive: false },
    );
    async function load() {
      const total = levels.reduce((n, l) => n + l.rooms.length, 0);
      // Spread a fixed texture budget across rooms, loading the active
      // scene first. The ordinary panorama path never allocates any of this.
      const max = low ? 10 : small ? 26 : 64;
      const secondaries = new Set(
        jobs
          .filter(j => input.partners?.[j.scene.id] != null)
          .sort(
            (a, b) =>
              Number(input.partners?.[b.scene.id] === active) -
              Number(input.partners?.[a.scene.id] === active),
          )
          .slice(0, low ? 0 : Math.max(0, max - total)),
      );
      const targetWidth = Math.min(
        low ? 512 : small ? 1024 : 1536,
        Math.sqrt(
          (2 * (low ? 1350000 : small ? 3200000 : 11000000)) /
            Math.min(max, Math.max(1, total + secondaries.size)),
        ),
      );
      const resolution = Math.max(384, Math.floor(targetWidth / 64) * 64);
      const empty = keep(rangeTexture({ width: 2, height: 1, meters: new Float32Array(2) }, 2));
      const selected = jobs
        .sort(
          (a, b) =>
            Number(b.scene.id === active || input.partners?.[b.scene.id] === active) -
              Number(a.scene.id === active || input.partners?.[a.scene.id] === active) ||
            Number(!!b.depth) - Number(!!a.depth),
        )
        .slice(0, max);
      const extras: Array<() => Promise<void>> = [];
      let ok = 0,
        depthSkipped = 0;
      for (const [n, j] of selected.entries()) {
        if (!photos) await waitForPhotos();
        if (signal.aborted) return;
        if (photos) report("Po ngarkohen pamjet · " + (n + 1) + "/" + selected.length);
        try {
          const atlas = input.atlases?.[j.scene.id];
          if (atlas) {
            const cap =
              atlas.v === 2
                ? Math.floor(Math.sqrt((low ? 1350000 : small ? 3200000 : 11000000) / Math.min(max, total)))
                : Math.floor(resolution / Math.SQRT2);
            const image = await readAtlas(atlas, Math.max(320, cap));
            if (signal.aborted) return;
            const g = bindAtlas(j, atlas);
            const texture = keep(new T.Texture(image));
            texture.colorSpace = T.SRGBColorSpace;
            texture.flipY = false;
            texture.needsUpdate = true;
            texture.anisotropy = small ? 1 : Math.min(4, renderer.capabilities.getMaxAnisotropy());
            const mat = keep(new T.MeshBasicMaterial({ map: texture }));
            j.material = mat;
            if (photos) j.floor.material = j.walls.material = mat;
            if (g) {
              if (g.userData.cutAttached) cutAttached.push(g.userData.cutAttached);
              const item = new T.Mesh(keep(g), mat);
              item.visible = photos;
              item.userData.scene = j.scene.id;
              j.group.add(item);
              details.push(item);
              targets.push(item);
            }
            ok++;
            draw();
            await new Promise(resolve => window.setTimeout(resolve, 16));
            continue;
          }
          const img = await panorama(j.scene, resolution, signal, low || total > 10);
          if (signal.aborted) return;
          const tex = keep(new T.CanvasTexture(img));
          tex.colorSpace = T.SRGBColorSpace;
          tex.flipY = false;
          tex.wrapS = T.RepeatWrapping;
          tex.generateMipmaps = !low;
          tex.minFilter = low ? T.LinearFilter : T.LinearMipmapLinearFilter;
          tex.anisotropy = small ? 1 : Math.min(4, renderer.capabilities.getMaxAnisotropy());
          const range = empty;
          const mat = keep(surfaceMaterial(j.room.camera, tex, range, j.room.height));
          j.material = mat;
          j.source = tex;
          if (photos) j.floor.material = j.walls.material = mat;
          ok++;
          draw();
          const packed = input.detail?.[j.scene.id];
          if (j.depth || packed || input.test?.id === j.scene.id) {
            try {
              const boundary = packed && input.test?.id !== j.scene.id ? roomDepth(j.room, 256) : undefined;
              const map =
                input.test?.id === j.scene.id
                  ? input.test.data
                  : packed
                    ? unpack(j.room, packed, boundary)
                    : await loadDepth(j.depth!, signal);
              if (signal.aborted) return;
              const compact = low || total > 12;
              const cols = low
                ? 128
                : small
                  ? total > 3
                    ? 128
                    : 256
                  : total > 6
                    ? 192
                    : total > 3
                      ? 256
                      : 512;
              const model = boundary ? interior(j.room, map, boundary, img, compact) : null;
              const m = model ?? reliefMesh(j.room, map, cols);
              const visible = model?.depth ?? map;
              if (m.indices.length) {
                const geo = keep(new T.BufferGeometry());
                geo.setAttribute("position", new T.BufferAttribute(m.vertices, 3));
                geo.setIndex(m.indices);
                const relief = keep(rangeTexture(visible, small ? 256 : 512));
                mat.uniforms.radial.value = relief;
                mat.uniforms.fill.value = keep(background(j.room, img, visible, boundary));
                const skin = keep(surfaceMaterial(j.room.camera, tex, relief, j.room.height, true, !!model));
                if (model) geo.setAttribute("shade", new T.BufferAttribute(model.shades, 1));
                const mesh = new T.Mesh(geo, skin);
                mesh.userData.scene = j.scene.id;
                j.group.add(mesh);
                details.push(mesh);
                mesh.visible = photos;
                targets.push(mesh);
                draw();
                // Prioritise the first image of every room. A missing
                // auxiliary picture cannot interrupt primary rendering.
                const id = input.partners?.[j.scene.id];
                if (id != null && secondaries.has(j))
                  extras.push(async () => {
                    const alt = scenes.find(s => s.id === id),
                      payload = input.detail?.[id];
                    const l = levels.find(t => t.floor === plan.pins[j.scene.id]?.floor);
                    if (!l || !alt || !payload) return;
                    const cam = camera(plan, l, alt);
                    if (!cam) return;
                    const range = unpack({ ...j.room, id, camera: cam }, payload);
                    const photo = await panorama(alt, resolution, signal, total > 10);
                    if (signal.aborted) return;
                    const texture = keep(new T.CanvasTexture(photo));
                    texture.colorSpace = T.SRGBColorSpace;
                    texture.flipY = false;
                    texture.wrapS = T.RepeatWrapping;
                    texture.anisotropy = tex.anisotropy;
                    mat.uniforms.altMap.value = texture;
                    mat.uniforms.altRange.value = keep(rangeTexture(range, 256));
                    mat.uniforms.altHeading.value = cam.offset;
                    mat.uniforms.altEye.value.set(cam.x, cam.y, cam.z);
                    mat.uniforms.useAlt.value = true;
                    draw();
                  });
              }
            } catch {
              depthSkipped++;
            }
          }
        } catch {
          /* The architectural shell is still interactive without imagery. */
        }
        if (signal.aborted) return;
        await new Promise(resolve => window.setTimeout(resolve, 25));
      }
      for (const refine of extras) {
        if (!photos) await waitForPhotos();
        if (signal.aborted) return;
        try {
          await refine();
        } catch {
          /* The primary image remains in use. */
        }
      }
      if (!signal.aborted && photos)
        report(
          [
            ok < total ? ok + "/" + total + " dhoma me foto" : "",
            depthSkipped ? "Disa harta nuk u hapën" : "",
          ]
            .filter(Boolean)
            .join(" · "),
        );
    }
    // Swap cached geometry and materials in the same renderer. Changing
    // display modes leaves the current zoom, orbit and texture budget intact.
    function cutaway(value: boolean) {
      if (signal.aborted || value === short) return;
      short = value;
      for (const part of slices) {
        part.walls.geometry = short ? part.cut : part.full;
        part.top.visible = short;
      }
      draw();
    }
    function setPhotos(value: boolean) {
      if (signal.aborted || (value === photos && started)) return;
      photos = value;
      for (const j of jobs) {
        j.floor.material = photos && j.material ? j.material : j.base;
        j.walls.material = photos && j.material ? j.material : white;
      }
      for (const m of details) m.visible = photos;
      if (photos) resume?.();
      if (photos && !started) {
        started = true;
        void load();
      }
      if (!photos) report("");
      draw();
    }
    setPhotos(photos);
    return { destroy, scale, rotate, reset, cutaway, setPhotos, inspect };
  } catch (error) {
    destroy();
    throw error;
  }
}
