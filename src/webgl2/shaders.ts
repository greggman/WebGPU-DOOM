// Shader sources and program setup shared by the classic WebGL2 backend
// (backend.ts) and the Render Pack renderer (packs.ts).

import { createProgram } from './glutil.js';

export const gbDecl = (gb: boolean): string =>
  gb ? 'layout(location=0) out vec4 fragColor; layout(location=1) out vec4 o_nd; layout(location=2) out uvec4 o_meta;' : 'out vec4 fragColor;';

export const WORLD_VS = (gb: boolean, needWorldPos: boolean): string => `#version 300 es
invariant gl_Position;
layout(location=0) in vec3 a_pos; layout(location=1) in vec2 a_uv;
layout(location=2) in float a_sector; layout(location=3) in float a_layer;
layout(location=4) in float a_lightMod;
${gb ? 'layout(location=5) in float a_surface;' : ''}   // packed surface kind|flags<<8 (surfaceid.ts)
uniform mat4 u_mvp;
out vec2 v_uv; flat out int v_sector; out float v_depth; flat out int v_layer; flat out int v_lightMod;
${needWorldPos ? 'out vec3 v_wpos;' : ''}
${gb ? 'flat out int v_surface;' : ''}
void main(){ vec4 c=u_mvp*vec4(a_pos,1.0); gl_Position=c; v_uv=a_uv; v_sector=int(a_sector); v_depth=c.w; v_layer=int(a_layer); v_lightMod=int(round(a_lightMod)); ${needWorldPos ? 'v_wpos=a_pos;' : ''} ${gb ? 'v_surface=int(a_surface);' : ''} }`;

export const GLSL_WORLD_ROW = `
  bool isFlat=v_lightMod==2;
  int row;
  if(u_fixedMap>=0){ row=u_fixedMap; }
  else {
    float light=texelFetch(u_sectorLight,ivec2(v_sector,0),0).r;
    int contrast=isFlat?0:v_lightMod;
    int lightnum=clamp(int(floor(light/16.0))+contrast+int(round(u_extralight)),0,15);
    int startMap=(15-lightnum)*4;
    int brighten;
    if(isFlat){
      int j=int(clamp(floor(v_depth/16.0),0.0,127.0));
      brighten=80/(j+1);
    } else {
      int j=int(clamp(floor(2560.0/max(v_depth,1.0)),0.0,47.0));
      brighten=j/2;
    }
    row=clamp(startMap-brighten,0,31);
  }
`;

export const SPRITE_VS = (gb: boolean): string => `#version 300 es
precision highp float;
layout(location=0) in vec3 a_pos; layout(location=1) in float a_layer;
layout(location=2) in float a_flip; layout(location=3) in float a_light;
uniform mat4 u_mvp; uniform vec3 u_camRight; uniform sampler2D u_texInfo;
${import.meta.LITE ? '' : 'uniform sampler2D u_hdInfo; uniform int u_useUpscaled;'}
out vec2 v_uv; flat out float v_light; out float v_depth; flat out int v_layer;
${import.meta.LITE ? '' : 'out vec3 v_wpos; flat out int v_mirror; flat out int v_fullbright;'}
${gb ? 'flat out vec3 v_nrm; flat out int v_meta; flat out int v_type;' : ''}
void main(){
  int layer = int(a_layer);
  vec4 info=texelFetch(u_texInfo,ivec2(layer,0),0);
  vec2 size=info.xy; float leftOff=info.z, topOff=info.w;
  float extraTop = 0.0;
  ${import.meta.LITE ? '' : `if(u_useUpscaled != 0 && size.x > 0.0) {
    vec4 hdMeta = texelFetch(u_hdInfo, ivec2(layer * 2 + 1, 0), 0);
    if(hdMeta.x >= 0.0) {
      float scaleX = hdMeta.z / size.x;
      if(scaleX > 0.0) extraTop = max(0.0, hdMeta.w / scaleX - size.y);
    }
  }`}
  float top=a_pos.y+topOff+extraTop, bottom=a_pos.y+topOff-size.y, left=-leftOff, right=left+size.x;
  ivec2 corners[6]=ivec2[6](ivec2(0,0),ivec2(1,0),ivec2(1,1),ivec2(0,0),ivec2(1,1),ivec2(0,1));
  ivec2 cs=corners[gl_VertexID];
  int flags=int(a_flip);
  vec2 uv=vec2(float(cs.x),float(cs.y));
  if((flags&1)!=0) uv.x=1.0-uv.x;
  float x=cs.x==1?right:left; float y=cs.y==1?bottom:top;
  vec3 world=vec3(a_pos.x,0.0,a_pos.z)+u_camRight*x+vec3(0.0,y,0.0);
  vec4 c=u_mvp*vec4(world,1.0); gl_Position=c;
  v_uv=uv; v_light=a_light; v_depth=c.w; v_layer=layer;
  ${import.meta.LITE ? '' : 'v_wpos=world; v_mirror=flags&1; v_fullbright=(a_light<0.0)?1:0;'}
  ${gb ? 'v_nrm=normalize(cross(u_camRight, vec3(0.0,1.0,0.0))); v_meta=((flags>>2)&7) | ((flags&1)<<3) | (((flags>>5)&7)<<4); v_type=(flags>>8)&255;' : ''}  // unit normal; category/type/flip -> rgba16uint meta
}`;

/** A program with every uniform location it may need looked up once, at creation. */
export interface CachedProg {
  prog: WebGLProgram;
  mvp: WebGLUniformLocation | null;
  fixedMap: WebGLUniformLocation | null;
  paletteRow: WebGLUniformLocation | null;
  extralight: WebGLUniformLocation | null;
  useUpscaled: WebGLUniformLocation | null;
  usePbr: WebGLUniformLocation | null;
  pbrCamPos: WebGLUniformLocation | null;
  pbrParams: WebGLUniformLocation | null;
  pbrLightPosRad: WebGLUniformLocation | null;
  pbrLightColInt: WebGLUniformLocation | null;
  camRight: WebGLUniformLocation | null;
  fuzzTick: WebGLUniformLocation | null;
  right: WebGLUniformLocation | null;
  forward: WebGLUniformLocation | null;
  tanHalfX: WebGLUniformLocation | null;
  tanHalfY: WebGLUniformLocation | null;
  vpRect: WebGLUniformLocation | null;
  skyLayer: WebGLUniformLocation | null;
  hudScale: WebGLUniformLocation | null;
  hudYaw: WebGLUniformLocation | null;
  hudPlayerLight: WebGLUniformLocation | null;
  hudExtraLight: WebGLUniformLocation | null;
  holidayMode: WebGLUniformLocation | null;
}

const SAMPLER_UNITS: ReadonlyArray<[string, number]> = [
  ['u_atlas', 0],
  ['u_texInfo', 1],
  ['u_sizes', 1],
  ['u_texTrans', 2],
  ['u_sectorLight', 3],
  ['u_colormap', 4],
  ['u_palette', 5],
  ['u_hdAtlas', 6],
  ['u_hdInfo', 7],
  ['u_pbrNormalAtlas', 8],
  ['u_fuzzBg', 8], // fuzz program only (no PBR samplers); unit 6 is its HD atlas
  ['u_pbrOrmAtlas', 9],
  ['u_pbrEmiAtlas', 10],
  ['u_pbrInfo', 11],
];

/** Compile a program, cache its uniform locations and bind its static sampler units
 *  (zero gl.getUniformLocation calls per frame). */
export function createCachedProg(gl: WebGL2RenderingContext, vs: string, fs: string): CachedProg {
  const prog = createProgram(gl, vs, fs);
  gl.useProgram(prog);
  for (const [name, unit] of SAMPLER_UNITS) {
    const loc = gl.getUniformLocation(prog, name);
    if (loc !== null) gl.uniform1i(loc, unit);
  }
  return {
    prog,
    mvp: gl.getUniformLocation(prog, 'u_mvp'),
    fixedMap: gl.getUniformLocation(prog, 'u_fixedMap'),
    paletteRow: gl.getUniformLocation(prog, 'u_paletteRow'),
    extralight: gl.getUniformLocation(prog, 'u_extralight'),
    useUpscaled: gl.getUniformLocation(prog, 'u_useUpscaled'),
    usePbr: gl.getUniformLocation(prog, 'u_usePbr'),
    pbrCamPos: gl.getUniformLocation(prog, 'u_pbrCamPos'),
    pbrParams: gl.getUniformLocation(prog, 'u_pbrParams'),
    pbrLightPosRad: gl.getUniformLocation(prog, 'u_pbrLightPosRad[0]'),
    pbrLightColInt: gl.getUniformLocation(prog, 'u_pbrLightColInt[0]'),
    camRight: gl.getUniformLocation(prog, 'u_camRight'),
    fuzzTick: gl.getUniformLocation(prog, 'u_fuzzTick'),
    right: gl.getUniformLocation(prog, 'u_right'),
    forward: gl.getUniformLocation(prog, 'u_forward'),
    tanHalfX: gl.getUniformLocation(prog, 'u_tanHalfX'),
    tanHalfY: gl.getUniformLocation(prog, 'u_tanHalfY'),
    vpRect: gl.getUniformLocation(prog, 'u_vpRect'),
    skyLayer: gl.getUniformLocation(prog, 'u_skyLayer'),
    hudScale: gl.getUniformLocation(prog, 'u_hudScale'),
    hudYaw: gl.getUniformLocation(prog, 'u_hudYaw'),
    hudPlayerLight: gl.getUniformLocation(prog, 'u_hudPlayerLight'),
    hudExtraLight: gl.getUniformLocation(prog, 'u_hudExtraLight'),
    holidayMode: gl.getUniformLocation(prog, 'u_holidayMode'),
  };
}
