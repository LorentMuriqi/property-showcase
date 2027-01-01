// Imported only by the admin build worker. Each fragment compares one
// equirectangular ray with up to three neighbours at 21 candidate ranges.
// The original CPU solver still checks independent rays and performs fusion.
import { H, W, type Shot } from "./field";
import { TAU, wallDistance, type Space } from "./geometry";

export type StereoView = Shot & { luma: Uint8Array; pick: Float32Array; support: Float32Array };
export type StereoBackend = "gpu" | "cpu";
const firstRow = H / 2 - 7,
  rows = Math.floor(H * 0.814) - firstRow;
const vertex = `#version 300 es
void main() {
  vec2 xy = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(xy, 0., 1.);
}`;

const fragment = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
precision highp sampler2D;
uniform sampler2DArray luminanceTex;
uniform sampler2DArray depthTex;
uniform sampler2D rays;
uniform vec3 delta[3]; // source x,z minus neighbour x,z and neighbour yaw
uniform int neighbourCount;
uniform float eye;
uniform int startRow;
out vec4 result;

float sq(float x) {return x*x;}

void main(){
  ivec2 dim = textureSize(depthTex,0).xy;
  int i = int(gl_FragCoord.x);
  int j = int(gl_FragCoord.y) + startRow;
  float rad = float(dim.x)/6.283185307179586;
  float prior = texelFetch(depthTex,ivec3(i,j,0),0).r;
  vec3 ray = texelFetch(rays, ivec2(i,0),0).xyz;
  float s=ray.x, c=ray.y, limit=ray.z;
  float pitch = (.5*float(dim.y)-float(j)-.5)/rad;
  float sy=sin(pitch), h=cos(pitch);
  result=vec4(0.,0.,float(i),float(j));
  if(prior<.48 || prior>6. || prior*h>limit+.19 || eye+sy*prior<-.09) return;

  float base[9];
  float total=0., sumSq=0.;
  for(int b=0;b<9;++b){
    ivec3 at=ivec3((i+b%3-1+dim.x)%dim.x,j+b/3-1,0);
    float t=floor(texelFetch(luminanceTex,at,0).r*255.+.5);
    total+=t; sumSq+=t*t;
    base[b]=t;
  }
  float variance=sumSq-total*total/9.;
  if(variance<115.)return;
  float inc=min(.048,.017*prior+.004);
  vec2 dir=h*vec2(s,-c);
  float best[21], high=0.;
  int chosen=-1;
  for(int q=0;q<21;++q){
    float d=prior+float(q-10)*inc, dy=sy*d;
    best[q]=-1.;
    if(d<.38 || eye+dy<-.06 || h*d>limit-.05)continue;
    float first=-1., second=-1.;
    for(int cam=0;cam<3;++cam){
      if(cam>=neighbourCount)break;
      vec2 xz=delta[cam].xy+d*dir;
      float r2=dot(xz,xz), r=sqrt(r2), d2=r2+dy*dy;
      if(r<.38 || d2>39.) continue;
      float len=sqrt(d2);
      float align=(dot(dir,xz)+sy*dy)/len;
      if(align>.989 || align<.45)continue;
      vec2 uv=.5*vec2(dim)+rad*vec2(atan(xz.x,-xz.y)-delta[cam].z,-atan(dy,r));
      uv.x=mod(uv.x,float(dim.x));
      if(uv.y<6.5 || uv.y>float(dim.y)-6.5) continue;
      float other=texelFetch(depthTex,ivec3(ivec2(uv),cam+1),0).r;
      if(other<=0. || abs(len-other)>.16+.145*len) continue;
      float f=dot(xz,vec2(s,-c)),g=dot(xz,vec2(c,s));
      vec2 du=vec2(d*h*f/r2,d*h*dy*g/(r*d2));
      vec2 dv=vec2(-d*sy*g/r2,d*(h*r+dy*sy*f/r)/d2);
      if(dot(abs(du)+abs(dv),vec2(1.))>6.)continue;
      float sum=0., squares=0.,product=0.;
      for(int b=0;b<9;++b) {
        vec2 pos=(uv+du*float(b%3-1)+dv*float(b/3-1))/vec2(dim);
        float l=255.*textureLod(luminanceTex,vec3(pos,float(cam+1)),0.).r;
        sum+=l; squares+=l*l; product+=l*base[b];
      }
      float v=squares-sum*sum/9.;
      if(v<75. || v>variance*13. || v*13.<variance)continue;
      float corr=(product-total*sum/9.)/sqrt(v*variance)-min(.5,abs(sum-total)/900.);
      if(corr<.36) continue;
      float value=corr-.042*sq((len-other)/(.08+.08*len));
      second=max(second,min(first,value));
      first=max(first,value);
    }
    float cost=first+.21*max(0.,second-.48)-.045*sq(float(q-10)/10.);
    best[q]=cost;
    if(cost>high){high=cost;chosen=q;}
  }
  if(high<.75 || chosen<=0 || chosen>=20)return;
  float rival=.4;
  for(int q=0;q<21;++q)if(abs(q-chosen)>2)rival=max(rival,best[q]);
  if(high-rival<.038)return;
  float left=best[chosen-1],right=best[chosen+1];
  float sub=clamp(.5*(right-left)/max(.00001,2.*high-left-right),-.5,.5);
  result.xy=vec2(prior+(float(chosen-10)+sub)*inc,min(1.,min((high-.62)*3.5,(high-rival)*6.)));
}`;

function check(x: unknown): asserts x {
  if (!x) throw Error("WebGL 2");
}
function setup(gl: WebGL2RenderingContext) {
  check(gl.getExtension("EXT_color_buffer_float"));
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  // Skip recognised software rasterizers. Never persist device information.
  const renderer = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
  check(
    !/swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render|warp\b/i.test(
      String(renderer),
    ),
  );
  const program = gl.createProgram();
  check(program);
  for (const [kind, src] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(kind);
    check(shader);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
      throw Error(gl.getShaderInfoLog(shader) ?? "shader");
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  check(gl.getProgramParameter(program, gl.LINK_STATUS));
  gl.useProgram(program);
  gl.disable(gl.DITHER);
  const uniform = (name: string) => {
    const u = gl.getUniformLocation(program, name);
    check(u);
    return u;
  };
  const slot = (unit: number, target: number) => {
    const t = gl.createTexture();
    check(t);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, t);
    const filter = unit === 0 ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, unit === 0 ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  for (let unit = 0; unit < 2; unit++) {
    slot(unit, gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, unit === 0 ? gl.R8 : gl.R32F, W, H, 4);
    gl.uniform1i(uniform(unit === 0 ? "luminanceTex" : "depthTex"), unit);
  }
  slot(2, gl.TEXTURE_2D);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, W, 1);
  gl.uniform1i(uniform("rays"), 2);
  const target = slot(3, gl.TEXTURE_2D);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, W, rows);
  const fbo = gl.createFramebuffer();
  check(fbo);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
  check(gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE);
  gl.viewport(0, 0, W, rows);
  gl.uniform1i(uniform("startRow"), firstRow);
  const delta = uniform("delta[0]"),
    eye = uniform("eye"),
    count = uniform("neighbourCount");
  const rays = new Float32Array(W * 4),
    readout = new Float32Array(W * rows * 4);
  const shifts = new Float32Array(9);
  check(gl.getError() === gl.NO_ERROR);
  return (room: Space, t: StereoView, peers: StereoView[]) => {
    check(!gl.isContextLost() && peers.length > 0 && peers.length <= 3);
    for (let i = 0; i < W; i++) {
      const a = ((i + 0.5) / W - 0.5) * TAU + t.c.offset;
      rays[i * 4] = Math.sin(a);
      rays[i * 4 + 1] = Math.cos(a);
      rays[i * 4 + 2] = Math.min(1000, wallDistance(room.walls, t.c, a));
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, 1, gl.RGBA, gl.FLOAT, rays);
    for (const [idx, o] of [t, ...peers].entries()) {
      check(o.depth.length === W * H && o.luma.length === W * H);
      if (idx) shifts.set([t.c.x - o.c.x, t.c.z - o.c.z, o.c.offset], (idx - 1) * 3);
      gl.activeTexture(gl.TEXTURE0);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, idx, W, H, 1, gl.RED, gl.UNSIGNED_BYTE, o.luma);
      gl.activeTexture(gl.TEXTURE1);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, idx, W, H, 1, gl.RED, gl.FLOAT, o.depth);
    }
    gl.uniform3fv(delta, shifts);
    gl.uniform1i(count, peers.length);
    gl.uniform1f(eye, t.c.y);
    gl.clearColor(0, 0, -1, -1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, W, rows, gl.RGBA, gl.FLOAT, readout);
    check(!gl.isContextLost() && gl.getError() === gl.NO_ERROR);
    for (let i = 0; i < W * rows; i++) {
      const k = firstRow * W + i,
        j = i * 4,
        d = readout[j],
        weight = readout[j + 1];
      // Markers catch blank render targets and incomplete driver readbacks.
      check(readout[j + 2] === i % W && readout[j + 3] === Math.floor(k / W));
      check(weight >= 0 && weight <= 1 && d >= 0 && d <= 6.5);
      if (d > 0) check(weight > 0 && Math.abs(d - t.depth[k]) <= 0.49);
      t.pick[k] = d;
      t.support[k] = weight;
    }
  };
}
type Device = { gl: WebGL2RenderingContext; run: ReturnType<typeof setup> };
let device: Device | undefined,
  disabled = false;
function release(gl?: WebGL2RenderingContext) {
  try {
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {}
}
export function releaseStereo() {
  release(device?.gl);
  device = undefined;
}

// At most one small context per admin worker. No global WebGL settings,
// GPU identifiers, images or runtime flags are written to the public model.
export function tryLocalStereo(room: Space, t: StereoView, peers: StereoView[], test: () => boolean) {
  if (disabled) return false;
  let gl = device?.gl;
  try {
    if (!device) {
      if (
        typeof OffscreenCanvas === "undefined" ||
        (typeof navigator !== "undefined" &&
          ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4) <= 2)
      ) {
        disabled = true;
        return false;
      }
      gl =
        new OffscreenCanvas(1, 1).getContext("webgl2", {
          alpha: false,
          depth: false,
          antialias: false,
          stencil: false,
          failIfMajorPerformanceCaveat: true,
        }) ?? undefined;
      check(gl);
      device = { gl, run: setup(gl) };
    }
    device.run(room, t, peers);
    check(test());
    return true;
  } catch {
    disabled = true;
    device = undefined;
    release(gl);
    t.pick.fill(0);
    t.support.fill(0);
    return false;
  }
}
