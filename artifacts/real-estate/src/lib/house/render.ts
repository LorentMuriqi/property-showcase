import * as T from "three";
import { getAuraDeviceProfile } from "../auraPerformance";
import {
  area,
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
import { loadDepth, panorama } from "./media";

type Input = {
  container: HTMLDivElement;
  plan: Plan;
  scenes: MapScene[];
  levels: Level[];
  active: number;
  pins: Map<number, HTMLButtonElement>;
  photos: boolean;
  test?: { id: number; data: Depth };
  onNavigate: (id: number) => void;
  report: (info: string) => void;
  fail: () => void;
};
type Job = { room: Space; scene: MapScene; depth?: string; group: T.Group; floor: T.Mesh; walls: T.Mesh };
const half = Math.PI / 2;
function triangles(position: number[], indices: number[]) {
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(position, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}
function shell(points: XY[], height: number) {
  const p = area(points) > 0 ? points : points.slice().reverse();
  const surface: number[] = [],
    sides: number[] = [],
    index: number[] = [],
    edges: number[] = [],
    trim: number[] = [];
  const low: number[] = [],
    lower: number[] = [];
  for (let i = 0; i < p.length; i++) {
    const [x, z] = p[i],
      [u, v] = p[(i + 1) % p.length];
    surface.push(x, 0, z);
    const j = 4 * i;
    sides.push(x, 0, z, u, 0, v, u, height, v, x, height, z);
    edges.push(j, j + 1, j + 2, j, j + 2, j + 3);
    low.push(x, -0.19, z, u, -0.19, v, u, 0.009, v, x, 0.009, z);
    lower.push(j, j + 1, j + 2, j, j + 2, j + 3);
    trim.push(x, 0.018, z, u, 0.018, v);
  }
  for (const [a, b, c] of T.ShapeUtils.triangulateShape(
    p.map(([x, z]) => new T.Vector2(x, z)),
    [],
  )) {
    const dir = (p[b][0] - p[a][0]) * (p[c][1] - p[a][1]) - (p[b][1] - p[a][1]) * (p[c][0] - p[a][0]);
    if (dir > 0) index.push(a, c, b);
    else index.push(a, b, c);
  }
  const line = new T.BufferGeometry();
  line.setAttribute("position", new T.Float32BufferAttribute(trim, 3));
  return {
    base: triangles(surface, index),
    sides: triangles(sides, edges),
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
function surfaceMaterial(c: Camera, map: T.Texture, range: T.Texture, both = false) {
  return new T.ShaderMaterial({
    side: both ? T.DoubleSide : T.FrontSide,
    uniforms: {
      pano: { value: map },
      radial: { value: range },
      isShell: { value: !both },
      eye: { value: new T.Vector3(c.x, c.y, c.z) },
      heading: { value: c.offset },
    },
    vertexShader: `varying vec3 pos;
    void main(){ pos=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `uniform sampler2D pano; uniform sampler2D radial; uniform bool isShell; uniform float heading; uniform vec3 eye; varying vec3 pos;
    void main(){
     vec3 d=pos-eye;
     float yaw=atan(d.x,-d.z)-heading;
     vec2 uv=vec2(fract(.5+yaw/6.28318530718),.5-atan(d.y,length(d.xz))/3.14159265359);
     vec3 c=texture2D(pano,uv).rgb;
     if(isShell){
      vec2 packDepth=texture2D(radial,uv).rg;
      float depth=dot(packDepth,vec2(65280.,255.))*.001;
      float mask=step(.02,depth)*smoothstep(.055+.018*depth,.14+.022*depth,length(d)-depth);
      vec3 base=mix(vec3(.38,.31,.235),vec3(.70,.68,.62),step(.01,pos.y));
      c=mix(c,base,mask);
     }
     float ao=.81+.19*smoothstep(0.,.16,pos.y);
     gl_FragColor=vec4(c*mix(ao,1.,step(pos.y,.001)),1.);
     #include <colorspace_fragment>
    }`,
  });
}

export function renderHouse(input: Input) {
  const { container, levels, scenes, plan, pins, active, report, onNavigate } = input;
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
    const slab = keep(new T.MeshLambertMaterial({ color: 0x62594d, side: T.DoubleSide }));
    const white = keep(new T.MeshLambertMaterial({ color: 0xeee7da }));
    const gold = keep(new T.LineBasicMaterial({ color: 0x978266 }));
    let levelY = 0;
    for (const l of levels) {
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
        );
        Object.values(shape).forEach(keep);
        const base = keep(
          new T.MeshLambertMaterial({
            color:
              room.scene === active ? 0xf2cf91 : [0xe6d9bf, 0xd6c7af, 0xe4dfd4, 0xc3cfcb][jobs.length % 4],
          }),
        );
        const floor: T.Mesh = new T.Mesh(shape.base, base),
          walls: T.Mesh = new T.Mesh(shape.sides, white);
        const edge = new T.LineSegments(shape.trim, gold);
        group.add(floor, walls, new T.Mesh(shape.plinth, slab), edge);
        for (const m of [floor, walls]) {
          m.userData.scene = room.scene;
          targets.push(m);
        }
        const spaceData = space(plan, l, room, source);
        if (spaceData) jobs.push({ room: spaceData, scene: source, depth: room.depth, group, floor, walls });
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
        places.forEach((loc, id) => {
          const btn = pins.get(id);
          if (!btn) return;
          scratch.copy(loc).project(view);
          btn.style.visibility =
            Math.max(Math.abs(scratch.x), Math.abs(scratch.y)) > 1 ? "hidden" : "visible";
          btn.style.transform =
            "translate(" +
            (((1 + scratch.x) * width) / 2).toFixed(1) +
            "px," +
            (((1 - scratch.y) * height) / 2).toFixed(1) +
            "px) translate(-50%,-50%)";
        });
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
        1.09 *
        Math.max(
          (Math.hypot(size.x, size.z) * 0.78 + size.y * 0.78) / 2,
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
      const id = cast.intersectObjects(targets, false)[0]?.object.userData.scene;
      if (id) onNavigate(id);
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
      const max = low ? 3 : small ? 7 : 18;
      const selected = jobs
        .sort(
          (a, b) =>
            Number(b.scene.id === active) - Number(a.scene.id === active) ||
            Number(!!b.depth) - Number(!!a.depth),
        )
        .slice(0, max);
      let ok = 0,
        depthSkipped = 0;
      for (const [n, j] of selected.entries()) {
        if (signal.aborted) return;
        report("Po ngarkohen pamjet · " + (n + 1) + "/" + selected.length);
        try {
          const img = await panorama(j.scene, low ? 512 : small ? 768 : 1024, signal, small || total > 10);
          if (signal.aborted) return;
          const tex = keep(new T.CanvasTexture(img));
          tex.colorSpace = T.SRGBColorSpace;
          tex.flipY = false;
          tex.wrapS = T.RepeatWrapping;
          tex.generateMipmaps = false;
          tex.minFilter = T.LinearFilter;
          const range = keep(rangeTexture(roomDepth(j.room, small ? 256 : 512), 512));
          const mat = keep(surfaceMaterial(j.room.camera, tex, range));
          j.floor.material = mat;
          j.walls.material = mat;
          ok++;
          draw();
          if (j.depth || input.test?.id === j.scene.id) {
            try {
              const map = input.test?.id === j.scene.id ? input.test.data : await loadDepth(j.depth!, signal);
              if (signal.aborted) return;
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
              const m = reliefMesh(j.room, map, cols);
              if (m.indices.length) {
                const geo = keep(new T.BufferGeometry());
                geo.setAttribute("position", new T.BufferAttribute(m.vertices, 3));
                geo.setIndex(m.indices);
                const relief = keep(rangeTexture(map, small ? 256 : 512));
                mat.uniforms.radial.value = relief;
                const mesh = new T.Mesh(geo, keep(surfaceMaterial(j.room.camera, tex, relief, true)));
                mesh.userData.scene = j.scene.id;
                j.group.add(mesh);
                targets.push(mesh);
                draw();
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
      if (!signal.aborted)
        report(
          [
            ok < total ? ok + "/" + total + " dhoma me foto" : "",
            depthSkipped ? "Disa harta nuk u hapën" : "",
          ]
            .filter(Boolean)
            .join(" · "),
        );
    }
    if (input.photos) void load();
    else report("");
    return { destroy, scale, rotate, reset };
  } catch (error) {
    destroy();
    throw error;
  }
}
