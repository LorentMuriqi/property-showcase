import * as T from "three";
import { chart, type Atlas, type Patch } from "./atlas";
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
};
function unpack(room: Space, payload: string) {
  const d = roomDepth(room, 256),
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
function background(room: Space, photo: HTMLCanvasElement, depth: Depth) {
  const w = 256,
    h = 128,
    N = w * h,
    base = roomDepth(room, w);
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

function surfaceMaterial(c: Camera, map: T.Texture, range: T.Texture, height: number, both = false) {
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
    void main(){ pos=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `uniform sampler2D altMap; uniform sampler2D altRange;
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
       c=mix(c,other,vis*smoothstep(.15,.4,face)*max(mask,agree*smoothstep(.24,.47,gain)));
      }
      c=mix(c,vec3(.68,.65,.60),smoothstep(height-.045,height-.018,pos.y));
     }
     float ao=.81+.19*smoothstep(0.,.16,pos.y);
     gl_FragColor=vec4(c*mix(ao,1.,step(pos.y,.001)),1.);
     #include <colorspace_fragment>
    }`,
  });
}

// Lower silhouette samples often stop a few centimetres above the floor.
// Close short unsupported edges with the colour of the nearest *observed*
// foreground sample. Never stretch the wallpaper to fill these sides.
function edgesBelow(m: ReturnType<typeof reliefMesh>, camera: Camera) {
  const v = m.vertices,
    t = m.indices,
    n = v.length / 3;
  const edges = new Map<number, number>();
  for (let i = 0; i < t.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = t[i + k],
        b = t[i + ((k + 1) % 3)],
        c = t[i + ((k + 2) % 3)];
      if (!edges.delete(b * n + a)) edges.set(a * n + b, c);
    }
  }
  const pos: number[] = [],
    uv: number[] = [],
    colors: number[] = [],
    index: number[] = [];
  for (const [key, c] of edges) {
    const a = Math.floor(key / n),
      b = key % n;
    const y0 = v[3 * a + 1],
      y1 = v[3 * b + 1];
    if (Math.max(y0, y1) > 1.3 || Math.min(y0, y1) < 0.025 || Math.abs(y0 - y1) > 0.19) continue;
    if (Math.hypot(v[3 * a] - v[3 * b], v[3 * a + 2] - v[3 * b + 2]) > 0.27) continue;
    const start = pos.length / 3;
    let first = 0;
    for (const j of [a, b]) {
      const x = v[3 * j],
        y = v[3 * j + 1],
        z = v[3 * j + 2];
      const bottom = Math.max(0.012, y - Math.min(y, 0.155));
      pos.push(x, y, z, x, bottom, z);
      const dx = 0.6 * x + 0.4 * v[3 * c] - camera.x,
        dz = 0.6 * z + 0.4 * v[3 * c + 2] - camera.z;
      const dv = 0.6 * y + 0.4 * v[3 * c + 1] - camera.y;
      let u = 0.5 + (Math.atan2(dx, -dz) - camera.offset) / (Math.PI * 2);
      const f = 0.5 - Math.atan2(dv, Math.hypot(dx, dz)) / Math.PI;
      if (j === a) first = u;
      else u -= Math.round(u - first);
      uv.push(u, f, u, f);
      colors.push(0.76, 0.76, 0.76, 0.38, 0.38, 0.38);
    }
    index.push(start, start + 1, start + 2, start + 2, start + 1, start + 3);
  }
  if (!index.length) return;
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
  g.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
  g.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
  g.setIndex(index);
  return g;
}

// Authored atlases are resolved only on opening the Dollhouse. They never
// contain remote texture addresses or require any client-side depth work.
async function readAtlas(asset: Atlas, budget: number) {
  const el = new Image();
  el.src = "data:image/webp;base64," + asset.image;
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
function bindAtlas(job: Job, asset: Atlas) {
  const planes = chart(job.room, asset.blocks, asset.size);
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
  if (!asset.blocks.length) return;
  const pos: number[] = [],
    coords: number[] = [],
    index: number[] = [];
  for (const r of planes.slice(1 + job.room.walls.length)) {
    const j = pos.length / 3;
    for (const [u, v] of [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ]) {
      pos.push(
        r.x + r.ux * u * r.w,
        r.y + (r.horizontal ? 0 : v * r.h),
        r.z + r.uz * u * r.w + (r.horizontal ? v * r.h : 0),
      );
      coords.push(...uv(r, u, v));
    }
    if (r.horizontal) index.push(j, j + 2, j + 1, j, j + 3, j + 2);
    else index.push(j, j + 1, j + 2, j, j + 2, j + 3);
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
      const doors = input.detail ? openings(l, plan, scenes) : [];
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
    let angle = -0.56,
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
      angle = top ? 0 : -0.56;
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
            const image = await readAtlas(atlas, Math.max(320, Math.floor(resolution / Math.SQRT2)));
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
          if (photos) j.floor.material = j.walls.material = mat;
          ok++;
          draw();
          const packed = input.detail?.[j.scene.id];
          if (j.depth || packed || input.test?.id === j.scene.id) {
            try {
              const map =
                input.test?.id === j.scene.id
                  ? input.test.data
                  : packed
                    ? unpack(j.room, packed)
                    : await loadDepth(j.depth!, signal);
              if (signal.aborted) return;
              const cols = packed
                ? low || total > 12
                  ? 128
                  : 256
                : low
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
              const m = reliefMesh(j.room, map, cols, !!packed);
              if (m.indices.length) {
                const geo = keep(new T.BufferGeometry());
                geo.setAttribute("position", new T.BufferAttribute(m.vertices, 3));
                geo.setIndex(m.indices);
                const relief = keep(rangeTexture(map, small ? 256 : 512));
                mat.uniforms.radial.value = relief;
                mat.uniforms.fill.value = keep(background(j.room, img, map));
                const mesh = new T.Mesh(
                  geo,
                  keep(surfaceMaterial(j.room.camera, tex, relief, j.room.height, true)),
                );
                mesh.userData.scene = j.scene.id;
                j.group.add(mesh);
                details.push(mesh);
                mesh.visible = photos;
                targets.push(mesh);
                if (packed && !small && !low && total <= 12) {
                  const border = edgesBelow(m, j.room.camera);
                  if (border) {
                    const side = new T.Mesh(
                      keep(border),
                      keep(new T.MeshBasicMaterial({ map: tex, side: T.DoubleSide, vertexColors: true })),
                    );
                    side.userData.scene = j.scene.id;
                    j.group.add(side);
                    details.push(side);
                    side.visible = photos;
                    targets.push(side);
                  }
                }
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
                    // A second mesh is useful only for surfaces *behind* visible
                    // foreground. Exclude every ray whose primary observation
                    // would otherwise see the sample in free space.
                    const c = j.room.camera;
                    const other = reliefMesh({ ...j.room, camera: cam }, range, cols, true);
                    const v = other.vertices,
                      visible = new Uint8Array(v.length / 3);
                    for (let i = 0; i < v.length; i += 3) {
                      const x = v[i] - c.x,
                        y = v[i + 1] - c.y,
                        z = v[i + 2] - c.z;
                      const u = 0.5 + (Math.atan2(x, -z) - c.offset) / (2 * Math.PI);
                      const row = 0.5 - Math.atan2(y, Math.hypot(x, z)) / Math.PI;
                      const d =
                        map.meters[
                          Math.floor(row * map.height) * map.width +
                            Math.floor((u - Math.floor(u)) * map.width)
                        ];
                      const delta = Math.hypot(x, y, z) - d;
                      if (d > 0 && delta > Math.max(0.15, 0.09 * d)) visible[i / 3] = 1;
                    }
                    const triangles: number[] = [];
                    for (let i = 0; i < other.indices.length; i += 3) {
                      const a = other.indices[i],
                        b = other.indices[i + 1],
                        c = other.indices[i + 2];
                      if (visible[a] + visible[b] + visible[c] >= 2) triangles.push(a, b, c);
                    }
                    if (triangles.length > 18) {
                      const patch = keep(new T.BufferGeometry());
                      patch.setAttribute("position", new T.BufferAttribute(v, 3));
                      patch.setIndex(triangles);
                      const detailMesh = new T.Mesh(
                        patch,
                        keep(surfaceMaterial(cam, texture, empty, j.room.height, true)),
                      );
                      detailMesh.userData.scene = j.scene.id;
                      j.group.add(detailMesh);
                      details.push(detailMesh);
                      detailMesh.visible = photos;
                      targets.push(detailMesh);
                    }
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
    return { destroy, scale, rotate, reset, cutaway, setPhotos };
  } catch (error) {
    destroy();
    throw error;
  }
}
