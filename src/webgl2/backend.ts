// WebGL2 implementation of the Renderer seam — the analogue of webgpu/backend.ts.
// Owns the GL context, the shared indexed-colour textures (atlas, per-layer
// info, PLAYPAL, COLORMAP, live sector light, animation redirect), and the four
// passes (world, sky, sprites, HUD), each a GLSL ES 3.0 port of its WGSL, plus
// the screen melt (wipe.ts) and automap (automap.ts). When a post-process factory
// is supplied the scene renders into a G-buffer (colour + normal/depth) and the
// filter (postprocess.ts) runs before the melt — mirroring the WebGPU backend.

import { createProgram, dataTexture2D } from './glutil.js';
import { createWebGL2Wipe } from './wipe.js';
import { createAutomap } from './automap.js';
import { automapLumps } from '../am_map.js';
import type { WebGL2PostProcessFactory } from './postprocess.js';
import { decodePatch, decodeFlat, type IndexedImage } from '../patch.js';
import { buildPaletteRGBA } from '../palette.js';
import { spriteTextures } from '../things.js';
import { initSpriteDefs, FUZZ_DY, FUZZ_DARKEN } from '../sprites.js';
import { statusBarLumps, weaponSpriteLumps, fontLumps } from '../st_stuff.js';
import { menuLumps } from '../m_menu.js';
import { wiLumps } from '../wi_stuff.js';
import { finaleLumps, finaleFlats } from '../f_finale.js';
import { borderLumps, borderFlats } from '../viewborder.js';
import type { Wad } from '../wad.js';
import type { Texture } from '../textures.js';
import { vertexStride, type LevelGeometry } from '../level.js';
import type { Renderer } from '../renderer.js';
import type { Quad } from '../hud2d.js';
import { SID_HUD } from '../spriteid.js';

// ---- shaders --------------------------------------------------------------

// The scene passes optionally write a 2nd MRT target (normal.xyz + linear depth.w)
// for the post-process G-buffer, exactly like the WebGPU passes. `gb` off yields
// the original single-output shaders so the plain page is unchanged.
const gbDecl = (gb: boolean): string =>
  gb ? 'layout(location=0) out vec4 fragColor; layout(location=1) out vec4 o_nd; layout(location=2) out uvec4 o_meta;' : 'out vec4 fragColor;';

const WORLD_VS = (gb: boolean): string => `#version 300 es
layout(location=0) in vec3 a_pos; layout(location=1) in vec2 a_uv;
layout(location=2) in float a_sector; layout(location=3) in float a_layer;
layout(location=4) in float a_lightMod;
${gb ? 'layout(location=5) in float a_surface;' : ''}   // packed surface kind|flags<<8 (surfaceid.ts)
uniform mat4 u_mvp;
out vec2 v_uv; flat out int v_sector; out float v_depth; flat out int v_layer; flat out int v_lightMod;
${gb ? 'out vec3 v_wpos; flat out int v_surface;' : ''}
void main(){ vec4 c=u_mvp*vec4(a_pos,1.0); gl_Position=c; v_uv=a_uv; v_sector=int(a_sector); v_depth=c.w; v_layer=int(a_layer); v_lightMod=int(round(a_lightMod)); ${gb ? 'v_wpos=a_pos; v_surface=int(a_surface);' : ''} }`;

const WORLD_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_texTrans;
uniform sampler2D u_sectorLight; uniform highp usampler2D u_colormap; uniform sampler2D u_palette;
uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
in vec2 v_uv; flat in int v_sector; in float v_depth; flat in int v_layer; flat in int v_lightMod; ${gbDecl(gb)}
${gb ? 'in vec3 v_wpos; flat in int v_surface;' : ''}
void main(){
  ${gb ? 'vec3 nrm = normalize(cross(dFdx(v_wpos), dFdy(v_wpos)));' : ''}
  int L=int(texelFetch(u_texTrans,ivec2(v_layer,0),0).r);
  vec2 sz=texelFetch(u_texInfo,ivec2(L,0),0).xy;
  ivec2 texel=clamp(ivec2(fract(v_uv)*sz),ivec2(0),ivec2(sz)-ivec2(1));
  uvec2 idx=texelFetch(u_atlas,ivec3(texel,L),0).rg;
  if(idx.g==0u) discard;
  int row;
  if(u_fixedMap>=0){ row=u_fixedMap; }
  else {
    float light=texelFetch(u_sectorLight,ivec2(v_sector,0),0).r;
    bool isFlat=v_lightMod==2;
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
  uint remap=texelFetch(u_colormap,ivec2(int(idx.r),row),0).r;
  fragColor=vec4(texelFetch(u_palette,ivec2(int(remap),u_paletteRow),0).rgb,1.0);
  ${gb ? 'o_nd = vec4(nrm, v_depth); o_meta = uvec4(uvec2(fract(v_uv) * 65535.0), uint(v_surface), 1u);' : ''}
}`;

const SKY_VS = `#version 300 es
out vec2 v_ndc;
void main(){ vec2 p=vec2(gl_VertexID==1?3.0:-1.0, gl_VertexID==2?3.0:-1.0); v_ndc=p; gl_Position=vec4(p,0.0,1.0); }`;

const SKY_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray;
uniform vec3 u_right,u_up,u_forward; uniform float u_tanHalf,u_aspect; uniform int u_skyLayer;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform sampler2D u_palette;
in vec2 v_ndc; ${gbDecl(gb)} const float PI=3.14159265359;
void main(){
  vec3 dir=normalize(u_forward + u_right*(v_ndc.x*u_tanHalf*u_aspect) + u_up*(v_ndc.y*u_tanHalf));
  vec2 sz=texelFetch(u_texInfo,ivec2(u_skyLayer,0),0).xy;
  float uu=fract(atan(-dir.z,dir.x)/(2.0*PI)*4.0);
  float vv=clamp((100.0-dir.y*128.0)/128.0,0.0,1.0);
  ivec2 skyTexel=clamp(ivec2(vec2(uu,vv)*sz),ivec2(0),ivec2(sz)-ivec2(1));
  uvec2 idx=texelFetch(u_atlas,ivec3(skyTexel,u_skyLayer),0).rg;
  fragColor=vec4(texelFetch(u_palette,ivec2(int(idx.r),0),0).rgb,1.0);
  ${gb ? 'o_nd = vec4(0.0, 0.0, 0.0, 20000.0); o_meta = uvec4(uint(uu * 65535.0), uint(vv * 65535.0), 0u, 0u);' : ''}
}`;

const SPRITE_VS = (gb: boolean): string => `#version 300 es
precision highp float;
layout(location=0) in vec3 a_pos; layout(location=1) in float a_layer;
layout(location=2) in float a_flip; layout(location=3) in float a_light;
uniform mat4 u_mvp; uniform vec3 u_camRight; uniform sampler2D u_texInfo;
out vec2 v_uv; flat out float v_light; out float v_depth; flat out int v_layer;
${gb ? 'flat out vec3 v_nrm; flat out int v_meta; flat out int v_type;' : ''}
void main(){
  vec4 info=texelFetch(u_texInfo,ivec2(int(a_layer),0),0);
  vec2 size=info.xy; float leftOff=info.z, topOff=info.w;
  float top=a_pos.y+topOff, bottom=top-size.y, left=-leftOff, right=left+size.x;
  ivec2 corners[6]=ivec2[6](ivec2(0,0),ivec2(1,0),ivec2(1,1),ivec2(0,0),ivec2(1,1),ivec2(0,1));
  ivec2 cs=corners[gl_VertexID];
  int flags=int(a_flip);
  vec2 uv=vec2(float(cs.x),float(cs.y));
  if((flags&1)!=0) uv.x=1.0-uv.x;
  float x=cs.x==1?right:left; float y=cs.y==1?bottom:top;
  vec3 world=vec3(a_pos.x,0.0,a_pos.z)+u_camRight*x+vec3(0.0,y,0.0);
  vec4 c=u_mvp*vec4(world,1.0); gl_Position=c;
  v_uv=uv; v_light=a_light; v_depth=c.w; v_layer=int(a_layer);
  ${gb ? 'v_nrm=normalize(cross(u_camRight, vec3(0.0,1.0,0.0))); v_meta=((flags>>2)&7) | ((flags&1)<<3) | (((flags>>5)&7)<<4); v_type=(flags>>8)&255;' : ''}  // unit normal; category/type/flip -> rgba16uint meta
}`;

const SPRITE_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_colormap;
uniform sampler2D u_palette; uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
in vec2 v_uv; flat in float v_light; in float v_depth; flat in int v_layer; ${gbDecl(gb)}
${gb ? 'flat in vec3 v_nrm; flat in int v_meta; flat in int v_type;' : ''}
void main(){
  vec2 size=texelFetch(u_texInfo,ivec2(v_layer,0),0).xy;
  ivec2 texel=ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0)));
  uvec2 idx=texelFetch(u_atlas,ivec3(texel,v_layer),0).rg;
  if(idx.g==0u) discard;
  int row;
  if(u_fixedMap>=0) row=u_fixedMap;
  else if(v_light<0.0) row=0;
  else {
    int lightnum=clamp(int(round(v_light))+int(round(u_extralight)),0,15);
    int j=int(clamp(floor(2560.0/max(v_depth,1.0)),0.0,47.0));
    row=clamp((15-lightnum)*4-(j/2),0,31);
  }
  uint remap=texelFetch(u_colormap,ivec2(int(idx.r),row),0).r;
  fragColor=vec4(texelFetch(u_palette,ivec2(int(remap),u_paletteRow),0).rgb,1.0);
  ${gb ? 'o_nd=vec4(v_nrm, v_depth); o_meta=uvec4(uvec2(clamp(v_uv,0.0,1.0)*65535.0), uint(v_type), uint(v_meta));' : ''}
}`;

const SPRITE_FUZZ_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo;
uniform sampler2D u_fuzzBg; uniform int u_fuzzTick;
in vec2 v_uv; flat in float v_light; in float v_depth; flat in int v_layer; ${gbDecl(gb)}
${gb ? 'flat in vec3 v_nrm; flat in int v_meta; flat in int v_type;' : ''}
const int FUZZ_DY[50] = int[50](${FUZZ_DY.join(', ')});
const float FUZZ_DARKEN[50] = float[50](${FUZZ_DARKEN.join(', ')});
void main(){
  vec2 size=texelFetch(u_texInfo,ivec2(v_layer,0),0).xy;
  ivec2 texel=ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0)));
  uvec2 idx=texelFetch(u_atlas,ivec3(texel,v_layer),0).rg;
  if(idx.g==0u) discard;
  ivec2 texSize=textureSize(u_fuzzBg,0);
  float cellSize=max(1.0,float(texSize.y)/200.0);
  uint vx=uint(max(0.0,gl_FragCoord.x)/cellSize);
  uint vy=uint(max(0.0,float(texSize.y)-gl_FragCoord.y)/cellSize);
  uint colHash=(vx*1664525u+1013904223u)^(uint(u_fuzzTick)*2246822519u);
  uint phase=(colHash^(colHash>>16u))%50u;
  int fuzzIdx=int((vy+phase)%50u);
  int dyPx=int(round(float(FUZZ_DY[fuzzIdx])*cellSize));
  int px=clamp(int(gl_FragCoord.x),0,texSize.x-1);
  int py=clamp(int(gl_FragCoord.y)-dyPx,0,texSize.y-1);
  vec3 bg=texelFetch(u_fuzzBg,ivec2(px,py),0).rgb;
  fragColor=vec4(bg*FUZZ_DARKEN[fuzzIdx],1.0);
  ${gb ? 'o_nd=vec4(v_nrm, v_depth); o_meta=uvec4(uvec2(clamp(v_uv,0.0,1.0)*65535.0), uint(v_type), uint(v_meta));' : ''}
}`;

const HUD_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 a_rect; layout(location=1) in float a_layer; layout(location=2) in float a_palRow;
out vec2 v_uv; flat out int v_layer; flat out int v_palRow; flat out int v_sid;
void main(){
  vec2 corners[6]=vec2[6](vec2(0,0),vec2(1,0),vec2(1,1),vec2(0,0),vec2(1,1),vec2(0,1));
  vec2 corner=corners[gl_VertexID];
  vec2 px=a_rect.xy+corner*a_rect.zw;
  gl_Position=vec4(px.x/320.0*2.0-1.0, 1.0-px.y/200.0*2.0, 0.0, 1.0);
  // Category (SID_*) is packed into the high 16 bits of a_layer.
  int packed=int(a_layer);
  v_uv=corner; v_layer=packed&0xffff; v_sid=packed>>16; v_palRow=int(a_palRow);
}`;

const HUD_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_sizes; uniform sampler2D u_palette;
in vec2 v_uv; flat in int v_layer; flat in int v_palRow; flat in int v_sid; ${gbDecl(gb)}
void main(){
  vec2 size=texelFetch(u_sizes,ivec2(v_layer,0),0).xy;
  uvec2 idx=texelFetch(u_atlas,ivec3(ivec2(v_uv*size),v_layer),0).rg;
  if(idx.g==0u) discard;
  fragColor=vec4(texelFetch(u_palette,ivec2(int(idx.r),v_palRow),0).rgb,1.0);
  ${gb ? 'o_nd=vec4(0.0,0.0,0.0,0.0); o_meta=uvec4(uvec2(clamp(v_uv,0.0,1.0)*65535.0), 0u, uint(v_sid));' : ''}
}`;

// ---- backend --------------------------------------------------------------

export function createWebGL2Backend(
  canvas: HTMLCanvasElement,
  wad: Wad,
  opts: { postProcessFactory?: WebGL2PostProcessFactory } = {},
): Renderer {
  const gl: WebGL2RenderingContext = canvas.getContext('webgl2', { antialias: false, alpha: false })
    ?? (() => { throw new Error('WebGL2 not available in this browser'); })();

  // Post-process: scene renders into a G-buffer (colour + normal/depth); the
  // filter runs before the melt. Needs float render targets (RGBA16F).
  const gb = !!opts.postProcessFactory;
  if (gb && !gl.getExtension('EXT_color_buffer_float')) {
    console.warn('EXT_color_buffer_float unavailable — post-process G-buffer may fail');
  }

  // Every atlas is tightly packed with no per-row padding. The default
  // UNPACK_ALIGNMENT of 4 would corrupt any RG8UI patch of odd width (row =
  // 2*odd bytes, not a multiple of 4): the upload shifts 2 bytes per row and the
  // layer reads back blank. That blanks odd-width sprites (green armour, the
  // flickering monster frames), odd-width menu patches, and narrow font glyphs
  // like "1". WebGPU is immune because writeTexture takes an explicit bytesPerRow.
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  const playpal = wad.lump('PLAYPAL'), colormap = wad.lump('COLORMAP');
  const palRows = Math.floor(playpal.length / (256 * 3));
  const rgba = buildPaletteRGBA(playpal, 0, palRows);
  const palTex = dataTexture2D(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, 256, palRows, rgba);
  const cmapRows = Math.floor(colormap.length / 256);
  const cmapTex = dataTexture2D(gl, gl.R8UI, gl.RED_INTEGER, gl.UNSIGNED_BYTE, 256, cmapRows, colormap.subarray(0, 256 * cmapRows));

  const worldProg = createProgram(gl, WORLD_VS(gb), WORLD_FS(gb));
  const skyProg = createProgram(gl, SKY_VS, SKY_FS(gb));
  const spriteProg = createProgram(gl, SPRITE_VS(gb), SPRITE_FS(gb));
  const spriteFuzzProg = createProgram(gl, SPRITE_VS(gb), SPRITE_FUZZ_FS(gb));
  const hudProg = createProgram(gl, HUD_VS, HUD_FS(gb));
  const U = (p: WebGLProgram, n: string): WebGLUniformLocation | null => gl.getUniformLocation(p, n);

  const wipe = createWebGL2Wipe(gl);
  const automapCtl = createAutomap(gl, gb);
  const postprocess = opts.postProcessFactory ? opts.postProcessFactory(gl) : null;

  // Sprites: shared for every level, decode once (same as the WebGPU backend).
  const sprTex = spriteTextures(wad, initSpriteDefs(wad));
  const sprIndex = new Map<string, number>();
  for (let i = 0; i < sprTex.length; i++) sprIndex.set(sprTex[i].name, i);

  // The world's globals, reused by the sprite pass (same mvp/tint/depth).
  let lastMvp: Float32Array = new Float32Array(16);
  let lastPalRow = 0, lastFixed = -1, lastExtra = 0;

  // HUD atlas: decode every UI patch (plus 64x64 flats for finale/borders) into its own 2D array.
  const hudPatchCandidates = [
    'TITLEPIC', 'CREDIT', 'HELP1', 'HELP2', 'HELP',
    ...statusBarLumps(), ...weaponSpriteLumps(), ...menuLumps(),
    ...fontLumps(), ...wiLumps(), ...finaleLumps(), ...borderLumps(), ...automapLumps(),
  ];
  const hudFlatCandidates = [...finaleFlats(), ...borderFlats()];
  const patchOf = new Map<string, IndexedImage>();
  const hudLayerOf = new Map<string, number>();
  { let hw = 1, hh = 1;
    const seen = new Set<string>();
    const imgs: { n: string; img: IndexedImage }[] = [];
    for (const n of hudPatchCandidates) {
      if (seen.has(n) || wad.checkNumForName(n) < 0) continue;
      seen.add(n);
      const img = decodePatch(wad.lump(n));
      hw = Math.max(hw, img.width); hh = Math.max(hh, img.height);
      imgs.push({ n, img });
    }
    for (const n of hudFlatCandidates) {
      if (seen.has(n) || wad.checkNumForName(n) < 0) continue;
      seen.add(n);
      const img = decodeFlat(wad.lump(n));
      hw = Math.max(hw, img.width); hh = Math.max(hh, img.height);
      imgs.push({ n, img });
    }
    const hudAtlas = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, hudAtlas);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RG8UI, hw, hh, imgs.length);
    const sizes = new Float32Array(imgs.length * 4);
    for (let i = 0; i < imgs.length; i++) {
      const { n, img } = imgs[i]; patchOf.set(n, img); hudLayerOf.set(n, i);
      sizes[i * 4] = img.width; sizes[i * 4 + 1] = img.height;
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, img.width, img.height, 1, gl.RG_INTEGER, gl.UNSIGNED_BYTE, img.data);
    }
    var hudAtlasTex = hudAtlas, hudSizesTex = dataTexture2D(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, imgs.length, 1, sizes);
  }

  // Per-level GPU set + per-frame state.
  let atlas: WebGLTexture | null = null, texInfo: WebGLTexture | null = null;
  let sectorLightTex: WebGLTexture | null = null, texTransTex: WebGLTexture | null = null;
  let worldVao: WebGLVertexArrayObject | null = null, worldVbo: WebGLBuffer | null = null;
  let vertexCount = 0, layerCount = 0, sectorCount = 0, spriteLayerOffset = 0;
  let width = 0, height = 0;

  // Post-process G-buffer: colour + normal/depth, both sampled by the filter.
  let gFbo: WebGLFramebuffer | null = null;
  let gColorTex: WebGLTexture | null = null, gNdTex: WebGLTexture | null = null, gUvTex: WebGLTexture | null = null, gDepthRb: WebGLRenderbuffer | null = null;
  // Snapshot of the rendered opaque scene colour, sampled by MF_SHADOW fuzz sprites.
  let fuzzBgTex: WebGLTexture | null = null;

  const emptyVao = gl.createVertexArray()!;
  const spriteVao = gl.createVertexArray()!;
  const spriteVbo = gl.createBuffer()!;
  const hudVao = gl.createVertexArray()!;
  const hudVbo = gl.createBuffer()!;

  function makeColorTex(internal: number, format: number, type: number, filter: number = gl.LINEAR): WebGLTexture {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  function resize(): void {
    const dpr = Math.min(window.devicePixelRatio, 2);
    width = canvas.width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    height = canvas.height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    wipe.resize(width, height);
    if (fuzzBgTex) gl.deleteTexture(fuzzBgTex);
    fuzzBgTex = makeColorTex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
    if (postprocess) {
      if (gColorTex) gl.deleteTexture(gColorTex);
      if (gNdTex) gl.deleteTexture(gNdTex);
      if (gUvTex) gl.deleteTexture(gUvTex);
      if (gDepthRb) gl.deleteRenderbuffer(gDepthRb);
      if (gFbo) gl.deleteFramebuffer(gFbo);
      gColorTex = makeColorTex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      gNdTex = makeColorTex(gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT);
      // Third target: integer meta (uv*65535, type, category|flip<<3|rot<<4).
      // RGBA16UI, NEAREST-only (integer textures can't linear-filter — which is
      // exactly what we want: the ids are point-sampled).
      gUvTex = makeColorTex(gl.RGBA16UI, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, gl.NEAREST);
      gDepthRb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, gDepthRb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
      gFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, gFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gColorTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, gNdTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, gUvTex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, gDepthRb);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      postprocess.setInputs(gColorTex, gNdTex, gUvTex);
    }
  }

  function makeAtlas(textures: Texture[]): void {
    let maxW = 1, maxH = 1;
    for (const t of textures) { maxW = Math.max(maxW, t.width); maxH = Math.max(maxH, t.height); }
    if (atlas) gl.deleteTexture(atlas);
    atlas = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RG8UI, maxW, maxH, textures.length);
    const info = new Float32Array(textures.length * 4);
    for (let i = 0; i < textures.length; i++) {
      const t = textures[i];
      info[i * 4] = t.width; info[i * 4 + 1] = t.height; info[i * 4 + 2] = t.leftOffset; info[i * 4 + 3] = t.topOffset;
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, t.width, t.height, 1, gl.RG_INTEGER, gl.UNSIGNED_BYTE, t.data);
    }
    if (texInfo) gl.deleteTexture(texInfo);
    texInfo = dataTexture2D(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, textures.length, 1, info);
  }

  function bindWorldTextures(prog: WebGLProgram): void {
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas); gl.uniform1i(U(prog, 'u_atlas'), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo); gl.uniform1i(U(prog, 'u_texInfo'), 1);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, cmapTex); gl.uniform1i(U(prog, 'u_colormap'), 4);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex); gl.uniform1i(U(prog, 'u_palette'), 5);
  }

  resize();

  return {
    patchOf,
    get width() { return width; },
    get height() { return height; },
    automap: automapCtl,
    postProcess: postprocess ?? undefined,
    spriteLayerOf(name) { const i = sprIndex.get(name); return i === undefined ? undefined : spriteLayerOffset + i; },
    resize,
    setLevel(geo, sectors) {
      sectorCount = sectors; layerCount = geo.textures.length; spriteLayerOffset = geo.textures.length;
      vertexCount = geo.count;
      makeAtlas([...geo.textures, ...sprTex]);
      if (!worldVao) { worldVao = gl.createVertexArray(); worldVbo = gl.createBuffer(); }
      gl.bindVertexArray(worldVao); gl.bindBuffer(gl.ARRAY_BUFFER, worldVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.vertices, gl.STATIC_DRAW);
      const stride = vertexStride(gb);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 12);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 20);
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 24);
      gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 1, gl.FLOAT, false, stride, 28);
      if (gb) { gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 1, gl.FLOAT, false, stride, 32); }
      gl.bindVertexArray(null);
      const trans = new Uint32Array(layerCount); for (let i = 0; i < layerCount; i++) trans[i] = i;
      if (texTransTex) gl.deleteTexture(texTransTex);
      texTransTex = dataTexture2D(gl, gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT, layerCount, 1, trans);
      if (sectorLightTex) gl.deleteTexture(sectorLightTex);
      sectorLightTex = dataTexture2D(gl, gl.R32F, gl.RED, gl.FLOAT, sectorCount, 1, new Float32Array(sectorCount));
    },
    updateGeometry(geo) {
      vertexCount = geo.count;
      gl.bindVertexArray(worldVao); gl.bindBuffer(gl.ARRAY_BUFFER, worldVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.vertices, gl.STATIC_DRAW); gl.bindVertexArray(null);
    },
    setGamma(level) {
      const gRgba = buildPaletteRGBA(playpal, level, palRows);
      gl.bindTexture(gl.TEXTURE_2D, palTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, palRows, gl.RGBA, gl.UNSIGNED_BYTE, gRgba);
    },
    setViewRect(vx, vy, vw, vh) {
      if (width <= 0 || height <= 0) return;
      const x0 = Math.max(0, Math.min(width - 1, Math.round((vx / 320) * width)));
      const y0 = Math.max(0, Math.min(height - 1, Math.round((vy / 200) * height)));
      const x1 = Math.max(x0 + 1, Math.min(width, Math.round(((vx + vw) / 320) * width)));
      const y1 = Math.max(y0 + 1, Math.min(height, Math.round(((vy + vh) / 200) * height)));
      const glY = height - y1;
      gl.enable(gl.SCISSOR_TEST);
      gl.viewport(x0, glY, x1 - x0, y1 - y0);
      gl.scissor(x0, glY, x1 - x0, y1 - y0);
    },
    resetViewRect() {
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, width, height);
    },
    isMelting: () => wipe.melting(),
    requestWipe: () => wipe.request(),
    beginFrame(clearMagenta) {
      if (postprocess) {
        // Snapshot the old screen (prev filter output) then render the scene into
        // the G-buffer instead of the melt target.
        wipe.capture();
        gl.bindFramebuffer(gl.FRAMEBUFFER, gFbo);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      } else {
        wipe.beginScene(); // binds the offscreen target + snapshots the old screen
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      if (postprocess) {
        // Colour: magenta/black; normal/depth: zero normal, far depth; uv: zero.
        gl.clearBufferfv(gl.COLOR, 0, [clearMagenta ? 1 : 0, 0, clearMagenta ? 1 : 0, 1]);
        gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 20000]);
        gl.clearBufferuiv(gl.COLOR, 2, [0, 0, 0, 0]); // integer meta target
        gl.clearBufferfv(gl.DEPTH, 0, [1]);
      } else {
        gl.clearColor(clearMagenta ? 1 : 0, 0, clearMagenta ? 1 : 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }
    },
    hudBeginFrame: () => {},
    drawSky(right, up, forward, tanHalfY, aspect, skyLayer) {
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(skyProg);
      gl.uniform3fv(U(skyProg, 'u_right'), right); gl.uniform3fv(U(skyProg, 'u_up'), up); gl.uniform3fv(U(skyProg, 'u_forward'), forward);
      gl.uniform1f(U(skyProg, 'u_tanHalf'), tanHalfY); gl.uniform1f(U(skyProg, 'u_aspect'), aspect); gl.uniform1i(U(skyProg, 'u_skyLayer'), skyLayer);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas); gl.uniform1i(U(skyProg, 'u_atlas'), 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo); gl.uniform1i(U(skyProg, 'u_texInfo'), 1);
      gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex); gl.uniform1i(U(skyProg, 'u_palette'), 5);
      gl.bindVertexArray(emptyVao); gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    drawWorld(mvp, paletteRow, fixedMap, extralight, sectorLight, texTrans) {
      gl.bindTexture(gl.TEXTURE_2D, sectorLightTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sectorCount, 1, gl.RED, gl.FLOAT, sectorLight);
      gl.bindTexture(gl.TEXTURE_2D, texTransTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, layerCount, 1, gl.RED_INTEGER, gl.UNSIGNED_INT, texTrans);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.BLEND);
      gl.useProgram(worldProg);
      gl.uniformMatrix4fv(U(worldProg, 'u_mvp'), false, mvp);
      gl.uniform1i(U(worldProg, 'u_fixedMap'), fixedMap); gl.uniform1i(U(worldProg, 'u_paletteRow'), paletteRow); gl.uniform1f(U(worldProg, 'u_extralight'), extralight);
      bindWorldTextures(worldProg);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, texTransTex); gl.uniform1i(U(worldProg, 'u_texTrans'), 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, sectorLightTex); gl.uniform1i(U(worldProg, 'u_sectorLight'), 3);
      gl.bindVertexArray(worldVao); gl.drawArrays(gl.TRIANGLES, 0, vertexCount);
      lastMvp = mvp; lastPalRow = paletteRow; lastFixed = fixedMap; lastExtra = extralight;
    },
    drawSprites(inst, opaqueCount, fuzzCount, cameraRight, fuzzTick) {
      const total = opaqueCount + fuzzCount;
      if (total <= 0) return;
      gl.bindVertexArray(spriteVao); gl.bindBuffer(gl.ARRAY_BUFFER, spriteVbo);
      gl.bufferData(gl.ARRAY_BUFFER, inst.subarray(0, total * 6), gl.DYNAMIC_DRAW);
      for (let i = 0; i < 4; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribDivisor(i, 1); }

      if (opaqueCount > 0) {
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 24, 12);
        gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, 16);
        gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 24, 20);
        gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.BLEND);
        gl.useProgram(spriteProg);
        gl.uniformMatrix4fv(U(spriteProg, 'u_mvp'), false, lastMvp);
        gl.uniform3fv(U(spriteProg, 'u_camRight'), cameraRight);
        gl.uniform1i(U(spriteProg, 'u_fixedMap'), lastFixed); gl.uniform1i(U(spriteProg, 'u_paletteRow'), lastPalRow); gl.uniform1f(U(spriteProg, 'u_extralight'), lastExtra);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas); gl.uniform1i(U(spriteProg, 'u_atlas'), 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo); gl.uniform1i(U(spriteProg, 'u_texInfo'), 1);
        gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, cmapTex); gl.uniform1i(U(spriteProg, 'u_colormap'), 4);
        gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex); gl.uniform1i(U(spriteProg, 'u_palette'), 5);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, opaqueCount);
      }

      if (fuzzCount > 0) {
        // Snapshot current FBO COLOR_ATTACHMENT0 (gColorTex in post-process, or
        // wipe's sceneTex in plain mode), then draw MF_SHADOW fuzz sprites with
        // depthMask(false) and no blending so they refract the scene behind them
        // without erasing behind-actors or requiring OES_draw_buffers_indexed.
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, fuzzBgTex);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);

        const base = opaqueCount * 24;
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, base + 0);
        gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 24, base + 12);
        gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, base + 16);
        gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 24, base + 20);
        gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(false); gl.disable(gl.BLEND);
        gl.useProgram(spriteFuzzProg);
        gl.uniformMatrix4fv(U(spriteFuzzProg, 'u_mvp'), false, lastMvp);
        gl.uniform3fv(U(spriteFuzzProg, 'u_camRight'), cameraRight);
        gl.uniform1i(U(spriteFuzzProg, 'u_fuzzTick'), fuzzTick | 0);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas); gl.uniform1i(U(spriteFuzzProg, 'u_atlas'), 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo); gl.uniform1i(U(spriteFuzzProg, 'u_texInfo'), 1);
        gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, fuzzBgTex); gl.uniform1i(U(spriteFuzzProg, 'u_fuzzBg'), 6);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, fuzzCount);
        gl.depthMask(true);
      }

      for (let i = 0; i < 4; i++) gl.vertexAttribDivisor(i, 0);
      gl.bindVertexArray(null);
    },
    drawAutomap() { automapCtl.draw(); },
    drawHud(quads, paletteRow) {
      let n = 0;
      const data = new Float32Array(quads.length * 6);
      for (const q of quads) {
        const layer = hudLayerOf.get(q.name); const img = patchOf.get(q.name);
        if (layer === undefined || !img) continue;
        const o = n * 6;
        data[o] = q.x - img.leftOffset; data[o + 1] = q.y - img.topOffset; data[o + 2] = img.width; data[o + 3] = img.height;
        // Category in the high 16 bits; layer index in the low 16.
        data[o + 4] = layer | ((q.sid ?? SID_HUD) << 16); data[o + 5] = paletteRow; n++;
      }
      if (n === 0) return;
      gl.bindVertexArray(hudVao); gl.bindBuffer(gl.ARRAY_BUFFER, hudVbo);
      gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, n * 6), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribDivisor(0, 1); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribDivisor(1, 1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 24, 16);
      gl.enableVertexAttribArray(2); gl.vertexAttribDivisor(2, 1); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, 20);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
      gl.useProgram(hudProg);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, hudAtlasTex); gl.uniform1i(U(hudProg, 'u_atlas'), 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, hudSizesTex); gl.uniform1i(U(hudProg, 'u_sizes'), 1);
      gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex); gl.uniform1i(U(hudProg, 'u_palette'), 5);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, n);
      for (let i = 0; i < 3; i++) gl.vertexAttribDivisor(i, 0);
      gl.bindVertexArray(null);
    },
    present: (dtMs) => {
      // Resolve the G-buffer through the filter into the melt's scene target, then
      // let the melt blit/melt that to the default framebuffer.
      if (postprocess) postprocess.render(wipe.sceneFramebuffer(), width, height, dtMs);
      wipe.present(dtMs);
      gl.flush();
    },
  };
}
