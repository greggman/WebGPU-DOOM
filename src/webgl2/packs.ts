// WebGL2 resources for everything a Render Pack can add on top of the classic WAD
// renderer: upscaled/overlay atlases, realtime Cook-Torrance GGX PBR shading, the
// holiday banner and the Christmas wall lights / snow. The WebGL2 counterpart of
// webgpu/packs.ts.
//
// backend.ts creates this only in the full builds (`import.meta.LITE` unset), so
// the plain page (dist/doom-webgl2.js) ships none of it.

import { createProgram, dataTexture2D } from './glutil.js';
import {
  GLSL_WORLD_ROW, SPRITE_VS, WORLD_VS, createCachedProg, gbDecl, type CachedProg,
} from './shaders.js';
import type { WebGL2PostProcess } from './postprocess.js';
import type { LevelGeometry } from '../level.js';
import type { Renderer } from '../renderer.js';
import { SID_HUD } from '../spriteid.js';
import { isLiquidFlat } from '../surfaceid.js';
import type { Texture } from '../textures.js';
import { VIRT_W, VIRT_H } from '../view.js';
import {
  ATLAS_MIP_LEVELS,
  DEFAULT_MANIFEST_URL,
  createEmptyHdInfo,
  GLSL_DOOM_SHADE_HELPERS,
  loadAndPackUpscaledLayered,
  renderAtlasPages,
  UpscaledPackLoader,
  type AssetRequest,
  type PackedAtlasLayout,
  type UpscaledConfig,
  type UpscaledControl,
  type UpscaledStatus,
} from '../upscaled.js';
import {
  DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
  GLSL_PBR_CORE_HELPERS,
  GLSL_PBR_LIQUID_HELPERS,
  MAX_PBR_LIGHTS,
  PbrPackLoader,
  loadAndPackPbrLayered,
  type PbrAssetRequest,
  type PbrConfig,
  type PbrControl,
  type PbrManifest,
  type PbrStatus,
} from '../pbr.js';
import {
  CHRISTMAS_HALO_STRIDE,
  CHRISTMAS_SNOW_STRIDE,
  CHRISTMAS_WIRE_STRIDE,
  GLSL_CHRISTMAS_HALO_FS,
  GLSL_CHRISTMAS_HALO_VS,
  GLSL_CHRISTMAS_SNOW_FS,
  GLSL_CHRISTMAS_SNOW_VS,
  GLSL_CHRISTMAS_WIRE_FS,
  GLSL_CHRISTMAS_WIRE_VS,
  type ChristmasLevelData,
} from '../christmas.js';

// ---- shaders --------------------------------------------------------------

const WORLD_DEPTH_FS = (gb: boolean): string => `#version 300 es
precision highp float;
${gbDecl(gb)}
void main(){ fragColor=vec4(0.0); ${gb ? 'o_nd=vec4(0.0); o_meta=uvec4(0u);' : ''} }`;

// Realtime PBR world fragment shader (analytical 2.5D TBN, zero liquid-noise registers).
const WORLD_PBR_FS = (gb: boolean, masked: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_texTrans;
uniform sampler2D u_sectorLight; uniform sampler2D u_palette;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
uniform sampler2DArray u_pbrNormalAtlas; uniform sampler2DArray u_pbrOrmAtlas; uniform sampler2DArray u_pbrEmiAtlas;
uniform sampler2D u_pbrInfo;
uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
in vec2 v_uv; flat in int v_sector; in float v_depth; flat in int v_layer; flat in int v_lightMod; in vec3 v_wpos; ${gbDecl(gb)}
${gb ? 'flat in int v_surface;' : ''}
${GLSL_DOOM_SHADE_HELPERS}
${GLSL_PBR_CORE_HELPERS}
void main(){
  vec3 geoN = cross(dFdx(v_wpos), dFdy(v_wpos));
  ${gb ? 'vec3 nrm = normalize(geoN);' : ''}
  vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);
  int L=int(texelFetch(u_texTrans,ivec2(v_layer,0),0).r);
  ${GLSL_WORLD_ROW}
  vec2 tiled = fract(v_uv);
  vec4 hdRect = texelFetch(u_hdInfo, ivec2(L * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(L * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);
  vec3 baseAlbedo;
  if(useHd) {
    vec2 sampleUV = hdRect.xy + tiled * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    ${masked ? 'if(hdTex.a < 0.5) discard;' : ''}
    baseAlbedo = hdTex.rgb;
  } else {
    vec2 sz=texelFetch(u_texInfo,ivec2(L,0),0).xy;
    ivec2 texel=clamp(ivec2(fract(v_uv)*sz),ivec2(0),ivec2(sz)-ivec2(1));
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,L),0).rg;
    ${masked ? 'if(idx.g==0u) discard;' : ''}
    baseAlbedo = texelFetch(u_palette, ivec2(int(idx.r), 0), 0).rgb;
  }
  vec4 pRect = texelFetch(u_pbrInfo, ivec2(L * 2, 0), 0);
  vec4 pMeta = texelFetch(u_pbrInfo, ivec2(L * 2 + 1, 0), 0);
  vec3 nSample = vec3(0.5, 0.5, 1.0);
  vec3 ormSample = vec3(1.0, 0.72, 0.0);
  vec3 emiSample = vec3(0.0);
  if(pMeta.x >= 0.0) {
    vec2 pUv = pRect.xy + tiled * pRect.zw;
    vec2 pDx = duvdx * pRect.zw;
    vec2 pDy = duvdy * pRect.zw;
    nSample = textureGrad(u_pbrNormalAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    ormSample = textureGrad(u_pbrOrmAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    if((int(pMeta.y + 0.5) & PBR_FLAG_EMISSIVE) != 0) {
      emiSample = textureGrad(u_pbrEmiAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    }
  }
  vec3 N = perturbNormalDoom25D(isFlat, geoN, u_pbrCamPos - v_wpos, nSample);
  vec3 rgb = shadeDoomPbr(baseAlbedo, N, v_wpos, ormSample, emiSample, row, u_paletteRow, u_fixedMap == 1);
  fragColor=vec4(rgb,1.0);
  ${gb ? 'o_nd = vec4(nrm, v_depth); o_meta = uvec4(uvec2(tiled * 65535.0), uint(v_surface), 1u);' : ''}
}`;

// Dedicated opaque liquid PBR fragment shader for non-G-buffer builds.
const WORLD_PBR_LIQUID_FS = (): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_texTrans;
uniform sampler2D u_sectorLight; uniform sampler2D u_palette;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
in vec2 v_uv; flat in int v_sector; in float v_depth; flat in int v_layer; flat in int v_lightMod; in vec3 v_wpos;
out vec4 fragColor;
${GLSL_DOOM_SHADE_HELPERS}
${GLSL_PBR_CORE_HELPERS}
${GLSL_PBR_LIQUID_HELPERS}
void main(){
  vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);
  int L=int(texelFetch(u_texTrans,ivec2(v_layer,0),0).r);
  ${GLSL_WORLD_ROW}
  vec2 tiled = fract(v_uv);
  vec4 hdRect = texelFetch(u_hdInfo, ivec2(L * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(L * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);
  vec3 baseAlbedo;
  if(useHd) {
    vec2 sampleUV = hdRect.xy + tiled * hdRect.zw;
    baseAlbedo = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw).rgb;
  } else {
    vec2 sz=texelFetch(u_texInfo,ivec2(L,0),0).xy;
    ivec2 texel=clamp(ivec2(fract(v_uv)*sz),ivec2(0),ivec2(sz)-ivec2(1));
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,L),0).rg;
    baseAlbedo = texelFetch(u_palette, ivec2(int(idx.r), 0), 0).rgb;
  }
  vec3 rgb = shadeDoomLiquidPbr(baseAlbedo, v_wpos, v_depth, row, u_paletteRow);
  fragColor=vec4(rgb,1.0);
}`;

const SPRITE_PBR_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo;
uniform sampler2D u_palette; uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
uniform vec3 u_camRight;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
uniform sampler2DArray u_pbrNormalAtlas; uniform sampler2DArray u_pbrOrmAtlas; uniform sampler2DArray u_pbrEmiAtlas;
uniform sampler2D u_pbrInfo;
in vec2 v_uv; flat in float v_light; in float v_depth; flat in int v_layer;
in vec3 v_wpos; flat in int v_mirror; flat in int v_fullbright; ${gbDecl(gb)}
${gb ? 'flat in vec3 v_nrm; flat in int v_meta; flat in int v_type;' : ''}
${GLSL_DOOM_SHADE_HELPERS}
${GLSL_PBR_CORE_HELPERS}
void main(){
  vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);
  int row;
  if(u_fixedMap>=0) row=u_fixedMap;
  else if(v_light<0.0) row=0;
  else {
    int lightnum=clamp(int(round(v_light))+int(round(u_extralight)),0,15);
    int j=int(clamp(floor(2560.0/max(v_depth,1.0)),0.0,47.0));
    row=clamp((15-lightnum)*4-(j/2),0,31);
  }
  vec4 hdRect = texelFetch(u_hdInfo, ivec2(v_layer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(v_layer * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);
  vec3 baseAlbedo;
  if(useHd) {
    vec2 halfTexel = vec2(0.5) / max(hdMeta.zw, vec2(1.0));
    vec2 sampleUV = hdRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    if(hdTex.a < 0.5) discard;
    baseAlbedo = hdTex.rgb;
  } else {
    vec2 size=texelFetch(u_texInfo,ivec2(v_layer,0),0).xy;
    ivec2 texel=ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0)));
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,v_layer),0).rg;
    if(idx.g==0u) discard;
    baseAlbedo = texelFetch(u_palette, ivec2(int(idx.r), 0), 0).rgb;
  }
  vec4 pRect = texelFetch(u_pbrInfo, ivec2(v_layer * 2, 0), 0);
  vec4 pMeta = texelFetch(u_pbrInfo, ivec2(v_layer * 2 + 1, 0), 0);
  vec3 nSample = vec3(0.5, 0.5, 1.0);
  vec3 pbrOrm = vec3(1.0, 0.72, 0.0);
  vec3 pbrEmi = vec3(0.0);
  if(pMeta.x >= 0.0) {
    vec2 halfTexel = vec2(0.5) / max(pMeta.zw, vec2(1.0));
    vec2 pUv = pRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * pRect.zw;
    vec2 pDx = duvdx * pRect.zw;
    vec2 pDy = duvdy * pRect.zw;
    nSample = textureGrad(u_pbrNormalAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    pbrOrm = textureGrad(u_pbrOrmAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    if((int(pMeta.y + 0.5) & PBR_FLAG_EMISSIVE) != 0) {
      pbrEmi = textureGrad(u_pbrEmiAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    }
  }
  vec3 pbrN = perturbNormalSprite(u_camRight, u_pbrCamPos - v_wpos, v_mirror, nSample);
  bool isFb = (v_fullbright != 0) || (u_fixedMap == 1);
  vec3 rgb = shadeDoomPbr(baseAlbedo, pbrN, v_wpos, pbrOrm, pbrEmi, row, u_paletteRow, isFb);
  fragColor=vec4(rgb,1.0);
  ${gb ? 'o_nd=vec4(v_nrm, v_depth); o_meta=uvec4(uvec2(clamp(v_uv,0.0,1.0)*65535.0), uint(v_type), uint(v_meta));' : ''}
}`;

const BANNER_VS = `#version 300 es
precision highp float;
uniform vec4 u_rect;
uniform vec2 u_hudScale;
out vec2 v_uv;
void main() {
  vec2 corners[6] = vec2[6](vec2(0,0), vec2(1,0), vec2(1,1), vec2(0,0), vec2(1,1), vec2(0,1));
  vec2 c = corners[gl_VertexID];
  vec2 px = u_rect.xy + c * u_rect.zw;
  vec2 ndc = vec2((px.x / ${VIRT_W}.0 * 2.0 - 1.0) * u_hudScale.x, (1.0 - px.y / ${VIRT_H}.0 * 2.0) * u_hudScale.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_uv = c;
}`;

const BANNER_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int;
uniform sampler2D u_bannerTex;
uniform int u_palRow;
uniform int u_cutoutOnly;
in vec2 v_uv;
${gbDecl(gb)}
${GLSL_DOOM_SHADE_HELPERS}
void main() {
  vec4 tex = texture(u_bannerTex, v_uv);
  if (tex.a < (u_cutoutOnly != 0 ? 0.35 : 0.02)) discard;
  vec3 rgb = applyDoomPaletteTint(tex.rgb, u_palRow);
  fragColor = vec4(rgb, u_cutoutOnly != 0 ? 1.0 : tex.a);
  ${gb ? `o_nd = vec4(0.0, 0.0, 0.0, 0.0); o_meta = uvec4(uvec2(v_uv * 65535.0), 0u, ${SID_HUD}u);` : ''}
}`;

// ---- renderer -------------------------------------------------------------

interface HdGlSet {
  key: string;
  spriteTex: WebGLTexture | null;
  spriteInfo: Float32Array<ArrayBuffer>;
  hudTex: WebGLTexture | null;
  hudInfo: Float32Array<ArrayBuffer>;
  hasWorldAssets: boolean;
}

interface HdGlCache {
  key: string;
  baseUrl: string | null;
  overlayUrl: string | null;
  nearestFilter: boolean;
  sharedSet: HdGlSet | null;
  sharedPromise: Promise<boolean> | null;
}

interface PbrGlSet {
  key: string;
  normalTex: WebGLTexture;
  ormTex: WebGLTexture;
  emiTex: WebGLTexture;
  infoData: Float32Array<ArrayBuffer>;
}

interface PbrGlCache {
  key: string;
  baseUrl: string;
  overlayUrl: string | null;
  spriteSet: PbrGlSet | null;
  hudSet: PbrGlSet | null;
  sharedPromise: Promise<boolean> | null;
}

const METALLIC_HUD_PANELS = new Set(['STBAR', 'STARMS', 'STFB0']);

type RendererMethod<K extends keyof Renderer> = NonNullable<Renderer[K]>;

export interface PackRendererDeps {
  gl: WebGL2RenderingContext;
  /** True when the G-buffer (post-process) targets are attached. */
  gb: boolean;
  postprocess: WebGL2PostProcess | null;
  /** World sprites, in atlas order (they follow the level's textures). */
  sprTex: ReadonlyArray<{ name: string }>;
  /** HUD patch names that are first-person weapon sprites. */
  weaponSet: ReadonlySet<string>;
  /** Every HUD atlas layer. */
  hudReqs: AssetRequest[];
  /** Attribute-less VAO for gl_VertexID quads. */
  emptyVao: WebGLVertexArrayObject;
}

export type PackRenderer = ReturnType<typeof createPackRenderer>;

export function createPackRenderer(deps: PackRendererDeps) {
  const { gl, gb, postprocess, sprTex, weaponSet, hudReqs, emptyVao } = deps;
  const makeCachedProg = (vs: string, fs: string): CachedProg => createCachedProg(gl, vs, fs);

  // The depth prepass must use the *same* vertex shader source as the passes it
  // covers (all WORLD_VS(gb, true)): GLSL only guarantees identical gl_Position
  // for identical code, and ANGLE/SwiftShader otherwise produce slightly different
  // depths that make the LEQUAL main pass drop distant ceiling/floor pixels.
  const worldDepthProg = makeCachedProg(WORLD_VS(gb, true), WORLD_DEPTH_FS(gb));
  const worldPbrOpaqueProg = makeCachedProg(WORLD_VS(gb, true), WORLD_PBR_FS(gb, false));
  const worldPbrMaskedProg = makeCachedProg(WORLD_VS(gb, true), WORLD_PBR_FS(gb, true));
  const worldPbrLiquidProg = !gb ? makeCachedProg(WORLD_VS(false, true), WORLD_PBR_LIQUID_FS()) : null;
  const spritePbrProg = makeCachedProg(SPRITE_VS(gb), SPRITE_PBR_FS(gb));
  const useDepthPrepass = true;
  const bannerProg = createProgram(gl, BANNER_VS, BANNER_FS(gb));
  const christmasWireProg = createProgram(gl, GLSL_CHRISTMAS_WIRE_VS, GLSL_CHRISTMAS_WIRE_FS(gb));
  const christmasHaloProg = createProgram(gl, GLSL_CHRISTMAS_HALO_VS, GLSL_CHRISTMAS_HALO_FS(gb));
  const christmasSnowProg = createProgram(gl, GLSL_CHRISTMAS_SNOW_VS, GLSL_CHRISTMAS_SNOW_FS(gb));
  const U = (p: WebGLProgram, n: string): WebGLUniformLocation | null => gl.getUniformLocation(p, n);

  const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
  const maxAniso = anisoExt ? Math.min(4, gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number) : 1;

  const makeSolidArrayTex = (r: number, g: number, b: number, a: number): WebGLTexture => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 1);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([r, g, b, a]));
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  };
  const makeInfoTex = (infoData: Float32Array<ArrayBuffer>): WebGLTexture =>
    dataTexture2D(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, infoData.length / 4, 1, infoData);

  // Upload pre-rendered atlas mip levels 0..3 (avoids slow ANGLE Metal
  // gl.generateMipmap stalls on 2048x2048 TEXTURE_2D_ARRAY layers).
  const uploadPackedAtlasTexture = (
    layout: PackedAtlasLayout,
    bitmaps: Map<number, ImageBitmap>,
    clearColor?: string,
    useAniso = true,
    nearestFilter = false,
  ): WebGLTexture => {
    const pages = renderAtlasPages(layout, bitmaps, ATLAS_MIP_LEVELS, clearColor);
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, ATLAS_MIP_LEVELS, gl.RGBA8, layout.pageSize, layout.pageSize, layout.pageCount);
    for (let p = 0; p < pages.length; p++) {
      for (let m = 0; m < pages[p].levels.length; m++) {
        const c = pages[p].levels[m];
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, m, 0, 0, p, c.width, c.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, c);
      }
    }
    if (nearestFilter) {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, 0);
    } else {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, ATLAS_MIP_LEVELS - 1);
      if (useAniso && anisoExt && maxAniso > 1) {
        gl.texParameterf(gl.TEXTURE_2D_ARRAY, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso);
      }
    }
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };

  const dummyHdTex = makeSolidArrayTex(0, 0, 0, 0);
  const dummyPbrNrmTex = makeSolidArrayTex(128, 128, 255, 255);
  const dummyPbrOrmTex = makeSolidArrayTex(255, 192, 0, 255);
  const dummyPbrEmiTex = makeSolidArrayTex(0, 0, 0, 255);

  // ---- Upscaled & overlay texture caches (base loaders shared across packs) ----
  const hdLoaders = new Map<string, UpscaledPackLoader>();
  const hdCaches = new Map<string, HdGlCache>();
  const getHdLoader = (url: string): UpscaledPackLoader => {
    let l = hdLoaders.get(url);
    if (!l) { l = new UpscaledPackLoader(url); hdLoaders.set(url, l); }
    return l;
  };
  const makeHdKey = (baseUrl: string | null, overlayUrl: string | null, nearest: boolean): string =>
    `${baseUrl ?? 'wad'}|${overlayUrl ?? ''}|${nearest ? 'n' : 'l'}`;
  const getHdCache = (baseUrl: string | null, overlayUrl: string | null, nearestFilter: boolean): HdGlCache => {
    const key = makeHdKey(baseUrl, overlayUrl, nearestFilter);
    let c = hdCaches.get(key);
    if (!c) {
      c = { key, baseUrl, overlayUrl, nearestFilter, sharedSet: null, sharedPromise: null };
      hdCaches.set(key, c);
    }
    return c;
  };

  let worldHdKey: string | null = null;
  let worldHdTex: WebGLTexture | null = null;
  let worldHdInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(1));
  let spriteHdInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(1));
  let hudHdInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(hudReqs.length));

  // ---- PBR caches (base loaders shared across overlays) ----
  const pbrLoaders = new Map<string, PbrPackLoader>();
  const pbrCaches = new Map<string, PbrGlCache>();
  const getPbrLoader = (url: string): PbrPackLoader => {
    let l = pbrLoaders.get(url);
    if (!l) { l = new PbrPackLoader(url); pbrLoaders.set(url, l); }
    return l;
  };
  const makePbrKey = (baseUrl: string, overlayUrl: string | null): string =>
    `${baseUrl}|${overlayUrl ?? ''}`;
  const getPbrCache = (baseUrl: string, overlayUrl: string | null = null): PbrGlCache => {
    const key = makePbrKey(baseUrl, overlayUrl);
    let c = pbrCaches.get(key);
    if (!c) {
      c = { key, baseUrl, overlayUrl, spriteSet: null, hudSet: null, sharedPromise: null };
      pbrCaches.set(key, c);
    }
    return c;
  };

  let worldPbrSet: PbrGlSet | null = null;
  let worldPbrInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(1));
  let spritePbrInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(1));
  let hudPbrInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(hudReqs.length));

  let currentWorldTextures: Texture[] = [];
  let currentSkyLayer = 0;
  let levelGen = 0;

  let upscaledWant = false;
  let upscaledEnabled = false;
  let upscaledStatus: UpscaledStatus = 'off';
  // Requested pack key (changes as soon as a switch is asked for) vs the pack whose
  // textures + coordinate tables are actually installed and drawn. Drawing only
  // ever uses the active key, so a switch never mixes two packs' data.
  let upscaledKey: string | null = null;
  let activeHdKey: string | null = null;
  let upscaledSeq = 0;
  const upscaledListeners = new Set<(enabled: boolean, status: UpscaledStatus) => void>();
  const notifyUpscaled = (): void => { for (const fn of upscaledListeners) fn(upscaledEnabled, upscaledStatus); };

  let pbrWant = false;
  let pbrEnabled = false;
  let pbrStatus: PbrStatus = 'off';
  let pbrManifestUrl: string | null = null;
  let pbrCacheKey: string | null = null;
  let activePbrKey: string | null = null;
  let pbrSeq = 0;
  const pbrListeners = new Set<(enabled: boolean, status: PbrStatus) => void>();
  const notifyPbr = (): void => { for (const fn of pbrListeners) fn(pbrEnabled, pbrStatus); };

  let christmasMode = false;
  let christmasRetro = false;
  let holidayBannerTex: WebGLTexture | null = null;

  const pbrCamScratch = new Float32Array(3);
  const pbrParamsScratch = new Float32Array(4);
  const pbrLightPosRadScratch = new Float32Array(MAX_PBR_LIGHTS * 4);
  const pbrLightColIntScratch = new Float32Array(MAX_PBR_LIGHTS * 4);
  let pbrActiveLightCount = 0;
  let hudYaw = 0;
  let hudPlayerLight = 0.8;
  let hudExtraLight = 0;

  const buildSpriteInfoForLevel = (worldCount: number, spriteInfo: Float32Array<ArrayBuffer> | null): Float32Array<ArrayBuffer> => {
    const out = createEmptyHdInfo(worldCount + sprTex.length);
    if (spriteInfo) out.set(spriteInfo, worldCount * 8);
    return out;
  };

  const bindHd = (cp: CachedProg, hdTex: WebGLTexture | null, hdInfo: WebGLTexture): void => {
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D_ARRAY, hdTex ?? dummyHdTex);
    gl.activeTexture(gl.TEXTURE7); gl.bindTexture(gl.TEXTURE_2D, hdInfo);
    if (cp.useUpscaled !== null) gl.uniform1i(cp.useUpscaled, upscaledEnabled ? 1 : 0);
  };

  const bindPbrUniforms = (cp: CachedProg): void => {
    if (cp.pbrCamPos !== null) gl.uniform3fv(cp.pbrCamPos, pbrCamScratch);
    if (cp.pbrParams !== null) gl.uniform4fv(cp.pbrParams, pbrParamsScratch);
    if (pbrActiveLightCount > 0) {
      if (cp.pbrLightPosRad !== null) gl.uniform4fv(cp.pbrLightPosRad, pbrLightPosRadScratch.subarray(0, pbrActiveLightCount * 4));
      if (cp.pbrLightColInt !== null) gl.uniform4fv(cp.pbrLightColInt, pbrLightColIntScratch.subarray(0, pbrActiveLightCount * 4));
    }
  };

  const bindPbrTextures = (pbrSet: PbrGlSet | null, pbrInfo: WebGLTexture): void => {
    gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D_ARRAY, pbrSet?.normalTex ?? dummyPbrNrmTex);
    gl.activeTexture(gl.TEXTURE9); gl.bindTexture(gl.TEXTURE_2D_ARRAY, pbrSet?.ormTex ?? dummyPbrOrmTex);
    gl.activeTexture(gl.TEXTURE10); gl.bindTexture(gl.TEXTURE_2D_ARRAY, pbrSet?.emiTex ?? dummyPbrEmiTex);
    gl.activeTexture(gl.TEXTURE11); gl.bindTexture(gl.TEXTURE_2D, pbrInfo);
  };

  async function ensureSharedHdLoaded(cache: HdGlCache): Promise<boolean> {
    if (cache.sharedSet) return true;
    if (!cache.sharedPromise) {
      cache.sharedPromise = (async () => {
        const baseLoader = cache.baseUrl ? getHdLoader(cache.baseUrl) : null;
        const overlayLoader = cache.overlayUrl ? getHdLoader(cache.overlayUrl) : null;
        const [baseManifest, overlayManifest] = await Promise.all([
          baseLoader ? baseLoader.loadManifest() : Promise.resolve(null),
          overlayLoader ? overlayLoader.loadManifest() : Promise.resolve(null),
        ]);
        if (baseLoader && !baseManifest) return false;
        if (overlayLoader && !overlayManifest) return false;

        const sprReqs: AssetRequest[] = sprTex.map((t, i) => ({ layer: i, category: 'sprites', name: t.name }));
        const [sprPacked, hudPacked] = await Promise.all([
          loadAndPackUpscaledLayered(sprTex.length, sprReqs, baseLoader, overlayLoader),
          loadAndPackUpscaledLayered(hudReqs.length, hudReqs, baseLoader, overlayLoader),
        ]);
        if (!sprPacked || !hudPacked) return false;
        if (sprPacked.loadedCount === 0 && hudPacked.loadedCount === 0 &&
            (sprPacked.matchedCount > 0 || hudPacked.matchedCount > 0)) {
          return false;
        }

        const hasWorldAssets = Boolean(
          (baseManifest && (Object.keys(baseManifest.categories.walls).length > 0 || Object.keys(baseManifest.categories.flats).length > 0)) ||
          (overlayManifest && (Object.keys(overlayManifest.categories.walls).length > 0 || Object.keys(overlayManifest.categories.flats).length > 0)),
        );

        cache.sharedSet = {
          key: cache.key,
          spriteTex: sprPacked.loadedCount > 0 ? uploadPackedAtlasTexture(sprPacked.layout, sprPacked.bitmaps, undefined, true, cache.nearestFilter) : null,
          spriteInfo: sprPacked.layout.infoData,
          hudTex: hudPacked.loadedCount > 0 ? uploadPackedAtlasTexture(hudPacked.layout, hudPacked.bitmaps, undefined, true, cache.nearestFilter) : null,
          hudInfo: hudPacked.layout.infoData,
          hasWorldAssets,
        };
        return true;
      })();
    }
    const ok = await cache.sharedPromise;
    if (!ok) cache.sharedPromise = null;
    return ok;
  }

  /** 'stale' = a newer pack request or level change superseded this load (nothing installed). */
  type LoadResult = 'ok' | 'stale' | 'failed';

  const hdRequestCurrent = (cache: HdGlCache, gen: number): boolean =>
    upscaledWant && upscaledKey === cache.key && gen === levelGen;

  /** Install a loaded upscaled pack's sprite/HUD coordinate tables together and make it the drawn pack. */
  function publishHd(cache: HdGlCache): void {
    const shared = cache.sharedSet!;
    gl.deleteTexture(spriteHdInfoTex);
    spriteHdInfoTex = makeInfoTex(buildSpriteInfoForLevel(currentWorldTextures.length, shared.spriteInfo));
    gl.deleteTexture(hudHdInfoTex);
    hudHdInfoTex = makeInfoTex(shared.hudInfo);
    activeHdKey = cache.key;
    if (!upscaledEnabled || upscaledStatus !== 'on') {
      upscaledEnabled = true;
      upscaledStatus = 'on';
      notifyUpscaled();
    }
  }

  async function loadWorldHdForCurrentLevel(cache: HdGlCache, gen: number): Promise<LoadResult> {
    const shared = cache.sharedSet;
    if (!shared || !hdRequestCurrent(cache, gen)) return 'stale';
    if (currentWorldTextures.length === 0 || !shared.hasWorldAssets) {
      if (worldHdTex) { gl.deleteTexture(worldHdTex); worldHdTex = null; }
      worldHdKey = cache.key;
      gl.deleteTexture(worldHdInfoTex);
      worldHdInfoTex = makeInfoTex(createEmptyHdInfo(Math.max(1, currentWorldTextures.length)));
      publishHd(cache);
      return 'ok';
    }
    const baseLoader = cache.baseUrl ? getHdLoader(cache.baseUrl) : null;
    const overlayLoader = cache.overlayUrl ? getHdLoader(cache.overlayUrl) : null;
    const reqs: AssetRequest[] = currentWorldTextures.map((t, i) => ({
      layer: i,
      category: t.category === 'flats' ? 'flats' : 'walls',
      name: t.name,
      skyWrapX: i === currentSkyLayer,
    }));
    const packed = await loadAndPackUpscaledLayered(currentWorldTextures.length, reqs, baseLoader, overlayLoader);
    if (!hdRequestCurrent(cache, gen)) return 'stale';
    if (!packed) return 'failed';
    const nextTex = packed.loadedCount > 0 ? uploadPackedAtlasTexture(packed.layout, packed.bitmaps, undefined, true, cache.nearestFilter) : null;
    if (worldHdTex) gl.deleteTexture(worldHdTex);
    worldHdTex = nextTex;
    worldHdKey = cache.key;
    gl.deleteTexture(worldHdInfoTex);
    worldHdInfoTex = makeInfoTex(packed.layout.infoData);
    publishHd(cache);
    return 'ok';
  }

  // HUD material sets keyed by the manifests that actually supply them: an overlay
  // that touches no HUD/weapon material (e.g. Christmas PBR) shares its base pack's
  // set instead of uploading a second identical copy.
  const hudPbrSets = new Map<string, Promise<PbrGlSet | null>>();
  const getHudPbrSet = (
    key: string,
    reqs: PbrAssetRequest[],
    baseLoader: PbrPackLoader,
    overlayLoader: PbrPackLoader | null,
  ): Promise<PbrGlSet | null> => {
    let p = hudPbrSets.get(key);
    if (!p) {
      p = loadAndPackPbrLayered(hudReqs.length, reqs, baseLoader, overlayLoader).then((packed) => {
        if (!packed || (packed.matchedCount > 0 && packed.loadedCount === 0)) return null;
        return {
          key,
          normalTex: packed.loadedCount > 0
            ? uploadPackedAtlasTexture(packed.layout, packed.normalBitmaps, '#8080ff', false)
            : makeSolidArrayTex(128, 128, 255, 255),
          ormTex: packed.loadedCount > 0
            ? uploadPackedAtlasTexture(packed.layout, packed.ormBitmaps, '#ffc000', false)
            : makeSolidArrayTex(255, 192, 0, 255),
          emiTex: packed.emissiveCount > 0
            ? uploadPackedAtlasTexture(packed.layout, packed.emissiveBitmaps, '#000000', false)
            : makeSolidArrayTex(0, 0, 0, 255),
          infoData: packed.layout.infoData,
        };
      });
      hudPbrSets.set(key, p);
      void p.then((set) => { if (!set) hudPbrSets.delete(key); });
    }
    return p;
  };

  async function ensureSharedPbrLoaded(cache: PbrGlCache): Promise<boolean> {
    if (cache.spriteSet && cache.hudSet) return true;
    if (!cache.sharedPromise) {
      cache.sharedPromise = (async () => {
        const baseLoader = getPbrLoader(cache.baseUrl);
        const overlayLoader = cache.overlayUrl ? getPbrLoader(cache.overlayUrl) : null;
        const [baseManifest, overlayManifest] = await Promise.all([
          baseLoader.loadManifest(),
          overlayLoader ? overlayLoader.loadManifest() : Promise.resolve(null),
        ]);
        if (!baseManifest || (overlayLoader && !overlayManifest)) return false;

        const sprReqs: PbrAssetRequest[] = sprTex.map((t, i) => ({ layer: i, category: 'sprites', name: t.name }));
        // Only decode & pack HUD patches that actually receive PBR shading (weapons + metallic panels).
        const hudPbrReqs: PbrAssetRequest[] = [];
        for (const r of hudReqs) {
          if (!weaponSet.has(r.name) && !METALLIC_HUD_PANELS.has(r.name)) continue;
          hudPbrReqs.push({
            layer: r.layer,
            category: r.category,
            name: r.name,
            hudShade: true,
          });
        }
        const overlayHasHud = Boolean(overlayManifest) &&
          hudPbrReqs.some((r) => overlayManifest!.categories[r.category]?.[r.name.toUpperCase()]);
        const hudKey = `${cache.baseUrl}|${overlayHasHud ? cache.overlayUrl : ''}`;
        const [sprPacked, hudSet] = await Promise.all([
          loadAndPackPbrLayered(sprTex.length, sprReqs, baseLoader, overlayLoader),
          getHudPbrSet(hudKey, hudPbrReqs, baseLoader, overlayHasHud ? overlayLoader : null),
        ]);
        if (!sprPacked || (sprPacked.matchedCount > 0 && sprPacked.loadedCount === 0) || !hudSet) return false;

        cache.spriteSet = {
          key: cache.key,
          normalTex: sprPacked.loadedCount > 0
            ? uploadPackedAtlasTexture(sprPacked.layout, sprPacked.normalBitmaps, '#8080ff', true)
            : makeSolidArrayTex(128, 128, 255, 255),
          ormTex: sprPacked.loadedCount > 0
            ? uploadPackedAtlasTexture(sprPacked.layout, sprPacked.ormBitmaps, '#ffc000', false)
            : makeSolidArrayTex(255, 192, 0, 255),
          emiTex: sprPacked.emissiveCount > 0
            ? uploadPackedAtlasTexture(sprPacked.layout, sprPacked.emissiveBitmaps, '#000000', false)
            : makeSolidArrayTex(0, 0, 0, 255),
          infoData: sprPacked.layout.infoData,
        };
        cache.hudSet = hudSet;
        return true;
      })();
    }
    const ok = await cache.sharedPromise;
    if (!ok) cache.sharedPromise = null;
    return ok;
  }

  const pbrRequestCurrent = (cache: PbrGlCache, gen: number): boolean =>
    pbrWant && pbrCacheKey === cache.key && gen === levelGen;

  /** Install a loaded PBR pack's sprite/HUD coordinate tables together and make it the drawn pack. */
  function publishPbr(cache: PbrGlCache): void {
    gl.deleteTexture(spritePbrInfoTex);
    spritePbrInfoTex = makeInfoTex(buildSpriteInfoForLevel(currentWorldTextures.length, cache.spriteSet?.infoData ?? null));
    if (cache.hudSet) {
      gl.deleteTexture(hudPbrInfoTex);
      hudPbrInfoTex = makeInfoTex(cache.hudSet.infoData);
    }
    activePbrKey = cache.key;
    if (!pbrEnabled || pbrStatus !== 'on') {
      pbrEnabled = true;
      pbrStatus = 'on';
      notifyPbr();
    }
  }

  async function loadWorldPbrForCurrentLevel(cache: PbrGlCache, gen: number): Promise<LoadResult> {
    if (!cache.spriteSet || !pbrRequestCurrent(cache, gen)) return 'stale';
    if (currentWorldTextures.length === 0) {
      publishPbr(cache);
      return 'ok';
    }
    const baseLoader = getPbrLoader(cache.baseUrl);
    const overlayLoader = cache.overlayUrl ? getPbrLoader(cache.overlayUrl) : null;
    const reqs: PbrAssetRequest[] = currentWorldTextures.map((t, i) => ({
      layer: i,
      category: t.category === 'flats' ? 'flats' : 'walls',
      name: t.name,
      skyWrapX: i === currentSkyLayer,
      liquid: t.category === 'flats' && isLiquidFlat(t.name),
    }));
    const packed = await loadAndPackPbrLayered(currentWorldTextures.length, reqs, baseLoader, overlayLoader);
    if (!pbrRequestCurrent(cache, gen)) return 'stale';
    if (!packed || (packed.matchedCount > 0 && packed.loadedCount === 0)) return 'failed';

    const normalTex = packed.loadedCount > 0
      ? uploadPackedAtlasTexture(packed.layout, packed.normalBitmaps, '#8080ff', true)
      : makeSolidArrayTex(128, 128, 255, 255);
    const ormTex = packed.loadedCount > 0
      ? uploadPackedAtlasTexture(packed.layout, packed.ormBitmaps, '#ffc000', false)
      : makeSolidArrayTex(255, 192, 0, 255);
    const emiTex = packed.emissiveCount > 0
      ? uploadPackedAtlasTexture(packed.layout, packed.emissiveBitmaps, '#000000', false)
      : makeSolidArrayTex(0, 0, 0, 255);
    if (worldPbrSet) {
      gl.deleteTexture(worldPbrSet.normalTex);
      gl.deleteTexture(worldPbrSet.ormTex);
      gl.deleteTexture(worldPbrSet.emiTex);
    }
    worldPbrSet = { key: cache.key, normalTex, ormTex, emiTex, infoData: packed.layout.infoData };
    gl.deleteTexture(worldPbrInfoTex);
    worldPbrInfoTex = makeInfoTex(packed.layout.infoData);
    publishPbr(cache);
    return 'ok';
  }

  async function applyUpscaledConfig(cfg: UpscaledConfig): Promise<boolean> {
    const seq = ++upscaledSeq;
    upscaledWant = cfg.enabled;
    if (!cfg.enabled) {
      upscaledEnabled = false;
      upscaledStatus = 'off';
      notifyUpscaled();
      return false;
    }

    const baseUrl = cfg.manifestUrl ?? (cfg.overlayManifestUrl ? null : DEFAULT_MANIFEST_URL);
    const overlayUrl = cfg.overlayManifestUrl ?? null;
    const nearest = Boolean(cfg.nearestFilter);
    const cache = getHdCache(baseUrl, overlayUrl, nearest);
    upscaledKey = cache.key;

    if (upscaledEnabled && upscaledStatus === 'on' && activeHdKey === cache.key && (currentWorldTextures.length === 0 || worldHdKey === cache.key)) {
      return true;
    }

    // Keep drawing the active pack (if any) until the requested one is fully loaded.
    upscaledStatus = 'loading';
    notifyUpscaled();
    const sharedOk = await ensureSharedHdLoaded(cache);
    if (seq !== upscaledSeq || !upscaledWant) return false;
    if (!sharedOk) {
      upscaledEnabled = false;
      upscaledStatus = 'error';
      notifyUpscaled();
      return false;
    }

    if (currentWorldTextures.length > 0 && worldHdKey === cache.key) {
      publishHd(cache);
      return true;
    }
    const result = await loadWorldHdForCurrentLevel(cache, levelGen);
    if (seq !== upscaledSeq || !upscaledWant) return false;
    if (result === 'failed') {
      upscaledEnabled = false;
      upscaledStatus = 'error';
      notifyUpscaled();
      return false;
    }
    // 'stale' here means the level changed mid-load: setLevel() reloads and publishes the requested pack.
    return result === 'ok';
  }

  const upscaled: UpscaledControl = {
    get enabled() { return upscaledEnabled; },
    get status() { return upscaledStatus; },
    get manifest() {
      const c = upscaledKey ? hdCaches.get(upscaledKey) : null;
      const url = c?.overlayUrl ?? c?.baseUrl ?? DEFAULT_MANIFEST_URL;
      return hdLoaders.get(url)?.manifest ?? null;
    },
    setEnabled(on: boolean): Promise<boolean> {
      return applyUpscaledConfig({ enabled: on, manifestUrl: DEFAULT_MANIFEST_URL });
    },
    setConfig: applyUpscaledConfig,
    toggle(): Promise<boolean> { return this.setEnabled(!upscaledWant); },
    onChange(listener) {
      upscaledListeners.add(listener);
      return () => { upscaledListeners.delete(listener); };
    },
  };

  const pbr: PbrControl = {
    get enabled() { return pbrEnabled; },
    get status() { return pbrStatus; },
    get activeManifestUrl() { return pbrManifestUrl; },
    get manifest(): PbrManifest | null {
      return pbrManifestUrl ? getPbrLoader(pbrManifestUrl).manifest : null;
    },
    async setConfig(cfg: PbrConfig): Promise<boolean> {
      const seq = ++pbrSeq;
      pbrWant = cfg.enabled;
      if (!cfg.enabled) {
        pbrEnabled = false;
        pbrStatus = 'off';
        notifyPbr();
        return true;
      }

      const url = cfg.manifestUrl ?? DEFAULT_PBR_ORIGINAL_MANIFEST_URL;
      const overlayUrl = cfg.overlayManifestUrl ?? null;
      const cache = getPbrCache(url, overlayUrl);
      pbrManifestUrl = url;
      pbrCacheKey = cache.key;

      if (pbrEnabled && pbrStatus === 'on' && activePbrKey === cache.key && (currentWorldTextures.length === 0 || worldPbrSet?.key === cache.key)) {
        return true;
      }

      // Keep drawing the active pack (if any) until the requested one is fully loaded.
      pbrStatus = 'loading';
      notifyPbr();

      const sharedOk = await ensureSharedPbrLoaded(cache);
      if (seq !== pbrSeq || !pbrWant) return false;
      if (!sharedOk) {
        pbrEnabled = false;
        pbrStatus = 'error';
        notifyPbr();
        return false;
      }

      if (currentWorldTextures.length > 0 && worldPbrSet?.key === cache.key) {
        publishPbr(cache);
        return true;
      }
      const result = await loadWorldPbrForCurrentLevel(cache, levelGen);
      if (seq !== pbrSeq || !pbrWant) return false;
      if (result === 'failed') {
        pbrEnabled = false;
        pbrStatus = 'error';
        notifyPbr();
        return false;
      }
      // 'stale' here means the level changed mid-load: setLevel() reloads and publishes the requested pack.
      return result === 'ok';
    },
    onChange(listener) {
      pbrListeners.add(listener);
      return () => { pbrListeners.delete(listener); };
    },
  };

  const christmasWireVao = gl.createVertexArray()!;
  const christmasWireVbo = gl.createBuffer()!;
  let christmasWireCount = 0;
  const christmasHaloVao = gl.createVertexArray()!;
  const christmasHaloVbo = gl.createBuffer()!;
  let christmasHaloCount = 0;
  const christmasSnowVao = gl.createVertexArray()!;
  const christmasSnowVbo = gl.createBuffer()!;
  let christmasSnowCount = 0;
  // The level whose Christmas buffers are still to be uploaded (lazily, on the first
  // Christmas draw), so non-seasonal packs never generate or upload them.
  let christmasPending: { readonly christmas: ChristmasLevelData } | null = null;

  function uploadChristmasBuffers(data: ChristmasLevelData): void {
    christmasWireCount = data.wallLights.wireVertexCount;
    gl.bindVertexArray(christmasWireVao); gl.bindBuffer(gl.ARRAY_BUFFER, christmasWireVbo);
    gl.bufferData(gl.ARRAY_BUFFER, data.wallLights.wireVertices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 24);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 28);

    christmasHaloCount = data.wallLights.haloCount;
    gl.bindVertexArray(christmasHaloVao); gl.bindBuffer(gl.ARRAY_BUFFER, christmasHaloVbo);
    gl.bufferData(gl.ARRAY_BUFFER, data.wallLights.haloInstances, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribDivisor(0, 1); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, CHRISTMAS_HALO_STRIDE, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribDivisor(1, 1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, CHRISTMAS_HALO_STRIDE, 16);

    christmasSnowCount = data.snow.count;
    gl.bindVertexArray(christmasSnowVao); gl.bindBuffer(gl.ARRAY_BUFFER, christmasSnowVbo);
    gl.bufferData(gl.ARRAY_BUFFER, data.snow.instances, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribDivisor(0, 1); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, CHRISTMAS_SNOW_STRIDE, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribDivisor(1, 1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, CHRISTMAS_SNOW_STRIDE, 16);
    gl.bindVertexArray(null);
  }

  const setPbrLighting: RendererMethod<'setPbrLighting'> = (camPos, lightPosRad, lightColInt, lightCount, timeSec, yawRad = 0, playerLight = 0.8, extraLight = 0) => {
    hudYaw = yawRad;
    hudPlayerLight = playerLight;
    hudExtraLight = extraLight;
    if (!pbrEnabled) {
      pbrActiveLightCount = 0;
      return;
    }
    pbrCamScratch[0] = camPos[0];
    pbrCamScratch[1] = camPos[1];
    pbrCamScratch[2] = camPos[2];
    const n = Math.min(lightCount, MAX_PBR_LIGHTS);
    pbrActiveLightCount = n;
    pbrParamsScratch[0] = n;
    pbrParamsScratch[1] = timeSec;
    pbrParamsScratch[2] = 1;
    pbrParamsScratch[3] = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      pbrLightPosRadScratch[o] = lightPosRad[o];
      pbrLightPosRadScratch[o + 1] = lightPosRad[o + 1];
      pbrLightPosRadScratch[o + 2] = lightPosRad[o + 2];
      const rad = Math.max(lightPosRad[o + 3], 1);
      pbrLightPosRadScratch[o + 3] = 1 / (rad * rad);
    }
    if (n > 0) {
      pbrLightColIntScratch.set(lightColInt.subarray(0, n * 4), 0);
    }
  };

  const setHolidayBanner: RendererMethod<'setHolidayBanner'> = (bannerCanvas, nearestFilter = false) => {
    if (holidayBannerTex) {
      gl.deleteTexture(holidayBannerTex);
      holidayBannerTex = null;
    }
    if (!bannerCanvas || bannerCanvas.width <= 0 || bannerCanvas.height <= 0) return;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bannerCanvas);
    const filt = nearestFilter ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    holidayBannerTex = t;
  };

  /** The caller has already set the 3D viewport. */
  const drawChristmasEffects: RendererMethod<'drawChristmasEffects'> = (mvp, cameraRight, cameraUp, timeSec, opts) => {
    const showLights = opts?.wallLights ?? true;
    const showSnow = opts?.outdoorSnow ?? true;
    const retro = opts?.retroStyle ?? christmasRetro;
    const opaque = opts?.phase !== 'translucent';
    const translucent = opts?.phase !== 'opaque';
    if (!showLights && !showSnow) return;
    if (christmasPending) {
      uploadChristmasBuffers(christmasPending.christmas);
      christmasPending = null;
    }

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.CULL_FACE);

    if (opaque && showLights && christmasWireCount > 0) {
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.useProgram(christmasWireProg);
      gl.uniformMatrix4fv(U(christmasWireProg, 'u_mvp'), false, mvp);
      gl.uniform1f(U(christmasWireProg, 'u_time'), timeSec);
      gl.bindVertexArray(christmasWireVao);
      gl.drawArrays(gl.TRIANGLES, 0, christmasWireCount);
    }

    // Halos and snow are colour-only: with the post-process G-buffer bound, route
    // them to attachment 0 alone so they never overwrite the normal/depth and
    // metadata the post-process passes read. This needs no OES_draw_buffers_indexed,
    // and with a single active draw buffer ordinary blending works everywhere.
    const beginTransparentPass = (additive: boolean): void => {
      gl.depthMask(false);
      if (gb) gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE, gl.NONE]);
      gl.enable(gl.BLEND);
      if (additive) gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    };
    const endTransparentPass = (): void => {
      gl.disable(gl.BLEND);
      if (gb) gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      gl.depthMask(true);
    };

    if (translucent && showLights && christmasHaloCount > 0) {
      beginTransparentPass(true);
      gl.useProgram(christmasHaloProg);
      gl.uniformMatrix4fv(U(christmasHaloProg, 'u_mvp'), false, mvp);
      gl.uniform3f(U(christmasHaloProg, 'u_camRight'), cameraRight[0], cameraRight[1], cameraRight[2]);
      gl.uniform3f(U(christmasHaloProg, 'u_camUp'), cameraUp[0], cameraUp[1], cameraUp[2]);
      gl.uniform1f(U(christmasHaloProg, 'u_time'), timeSec);
      gl.uniform1i(U(christmasHaloProg, 'u_cutoutOnly'), 0);
      gl.bindVertexArray(christmasHaloVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, christmasHaloCount);
      endTransparentPass();
    }

    if (translucent && showSnow && christmasSnowCount > 0) {
      beginTransparentPass(false);
      gl.useProgram(christmasSnowProg);
      gl.uniformMatrix4fv(U(christmasSnowProg, 'u_mvp'), false, mvp);
      gl.uniform3f(U(christmasSnowProg, 'u_camRight'), cameraRight[0], cameraRight[1], cameraRight[2]);
      gl.uniform3f(U(christmasSnowProg, 'u_camUp'), cameraUp[0], cameraUp[1], cameraUp[2]);
      gl.uniform1f(U(christmasSnowProg, 'u_time'), timeSec);
      gl.uniform1f(U(christmasSnowProg, 'u_retroMode'), retro ? 1.0 : 0.0);
      gl.uniform1i(U(christmasSnowProg, 'u_cutoutOnly'), 0);
      gl.bindVertexArray(christmasSnowVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, christmasSnowCount);
      endTransparentPass();
    }

    gl.bindVertexArray(null);
  };

  return {
    get upscaledEnabled() { return upscaledEnabled; },
    get pbrEnabled() { return pbrEnabled; },
    get christmasMode() { return christmasMode; },
    get hasHolidayBanner() { return holidayBannerTex !== null; },
    upscaled,
    pbr,
    spritePbrProg,
    setPbrLighting,
    setChristmasMode(enabled: boolean, retroStyle = false) {
      christmasMode = enabled;
      christmasRetro = retroStyle;
    },
    setHolidayBanner,
    drawChristmasEffects,

    /** Drop the previous level's world atlases and start loading the requested packs' for this one. */
    setLevel(geo: LevelGeometry): void {
      levelGen++;
      currentWorldTextures = geo.textures;
      currentSkyLayer = geo.skyLayer;
      if (worldHdTex) { gl.deleteTexture(worldHdTex); worldHdTex = null; }
      worldHdKey = null;
      const activeHdCache = activeHdKey ? hdCaches.get(activeHdKey) ?? null : null;
      gl.deleteTexture(worldHdInfoTex);
      worldHdInfoTex = makeInfoTex(createEmptyHdInfo(geo.textures.length));
      gl.deleteTexture(spriteHdInfoTex);
      spriteHdInfoTex = makeInfoTex(buildSpriteInfoForLevel(geo.textures.length, activeHdCache?.sharedSet?.spriteInfo ?? null));

      if (worldPbrSet) {
        gl.deleteTexture(worldPbrSet.normalTex);
        gl.deleteTexture(worldPbrSet.ormTex);
        gl.deleteTexture(worldPbrSet.emiTex);
        worldPbrSet = null;
      }
      const activeSprPbrInfo = activePbrKey ? (pbrCaches.get(activePbrKey)?.spriteSet?.infoData ?? null) : null;
      gl.deleteTexture(worldPbrInfoTex);
      worldPbrInfoTex = makeInfoTex(createEmptyHdInfo(geo.textures.length));
      gl.deleteTexture(spritePbrInfoTex);
      spritePbrInfoTex = makeInfoTex(buildSpriteInfoForLevel(geo.textures.length, activeSprPbrInfo));

      const requestedHdCache = upscaledKey ? hdCaches.get(upscaledKey) ?? null : null;
      if (upscaledWant && requestedHdCache) {
        const gen = levelGen;
        void ensureSharedHdLoaded(requestedHdCache).then((ok) => {
          if (ok) void loadWorldHdForCurrentLevel(requestedHdCache, gen);
        });
      }
      const requestedPbrCache = pbrCacheKey ? pbrCaches.get(pbrCacheKey) ?? null : null;
      if (pbrWant && requestedPbrCache) {
        const gen = levelGen;
        void ensureSharedPbrLoaded(requestedPbrCache).then((ok) => {
          if (ok) void loadWorldPbrForCurrentLevel(requestedPbrCache, gen);
        });
      }
      // Christmas strands + snow are generated/uploaded on the first Christmas draw.
      christmasWireCount = christmasHaloCount = christmasSnowCount = 0;
      christmasPending = geo;
    },

    /** World/sky HD atlas for the program in use. */
    bindWorldHd(cp: CachedProg): void { bindHd(cp, worldHdTex, worldHdInfoTex); },
    /** Sprite HD atlas for the program in use. */
    bindSpriteHd(cp: CachedProg): void {
      bindHd(cp, activeHdKey ? (hdCaches.get(activeHdKey)?.sharedSet?.spriteTex ?? null) : null, spriteHdInfoTex);
    },
    /** Sprite PBR material maps + lights for `spritePbrProg`. */
    bindSpritePbr(): void {
      bindPbrTextures(activePbrKey ? (pbrCaches.get(activePbrKey)?.spriteSet ?? null) : null, spritePbrInfoTex);
      bindPbrUniforms(spritePbrProg);
    },
    /** HUD HD atlas, material maps and lighting for the program in use. */
    bindHud(cp: CachedProg): void {
      bindHd(cp, activeHdKey ? (hdCaches.get(activeHdKey)?.sharedSet?.hudTex ?? null) : null, hudHdInfoTex);
      gl.uniform1i(cp.usePbr, pbrEnabled ? 1 : 0);
      if (!pbrEnabled) return;
      bindPbrTextures(activePbrKey ? (pbrCaches.get(activePbrKey)?.hudSet ?? null) : null, hudPbrInfoTex);
      gl.uniform1f(cp.hudYaw, hudYaw);
      gl.uniform1f(cp.hudPlayerLight, hudPlayerLight);
      gl.uniform1f(cp.hudExtraLight, hudExtraLight);
    },

    drawHolidayBanner(
      q: { x: number; y: number }, w: number, h: number,
      paletteRow: number, hudScaleX: number, hudScaleY: number, canBlend: boolean,
    ): void {
      gl.useProgram(bannerProg);
      gl.uniform4f(U(bannerProg, 'u_rect'), q.x, q.y, w, h);
      gl.uniform2f(U(bannerProg, 'u_hudScale'), hudScaleX, hudScaleY);
      gl.uniform1i(U(bannerProg, 'u_palRow'), paletteRow & 0xff);
      gl.uniform1i(U(bannerProg, 'u_cutoutOnly'), canBlend ? 0 : 1);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, holidayBannerTex); gl.uniform1i(U(bannerProg, 'u_bannerTex'), 0);
      gl.bindVertexArray(emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    },

    /** Draw the whole level with PBR programs. The level VAO and textures are already bound;
     *  `setCommon` selects a program and sets its per-frame world uniforms. */
    drawWorldPbr(
      mvp: Float32Array,
      counts: { opaque: number; liquid: number; masked: number },
      setCommon: (cp: CachedProg) => void,
      worldClassicOpaqueProg: CachedProg,
    ): void {
      const opaqueVertexCount = counts.opaque, liquidVertexCount = counts.liquid, maskedVertexCount = counts.masked;
      const solidAndLiquid = opaqueVertexCount + liquidVertexCount;
      bindPbrTextures(worldPbrSet, worldPbrInfoTex);
      const waterPbrOn = Boolean(postprocess?.isWaterPbrEnabled());
      const prepass = useDepthPrepass && solidAndLiquid > 0;
      if (prepass) {
        gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW);
        gl.colorMask(false, false, false, false);
        gl.useProgram(worldDepthProg.prog);
        gl.uniformMatrix4fv(worldDepthProg.mvp, false, mvp);
        gl.drawArrays(gl.TRIANGLES, 0, solidAndLiquid);
        gl.colorMask(true, true, true, true);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
      }
      gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW);
      if (postprocess) {
        if (waterPbrOn) {
          if (opaqueVertexCount > 0) {
            setCommon(worldPbrOpaqueProg);
            bindPbrUniforms(worldPbrOpaqueProg);
            gl.drawArrays(gl.TRIANGLES, 0, opaqueVertexCount);
          }
          if (liquidVertexCount > 0) {
            setCommon(worldClassicOpaqueProg);
            gl.drawArrays(gl.TRIANGLES, opaqueVertexCount, liquidVertexCount);
          }
        } else if (solidAndLiquid > 0) {
          setCommon(worldPbrOpaqueProg);
          bindPbrUniforms(worldPbrOpaqueProg);
          gl.drawArrays(gl.TRIANGLES, 0, solidAndLiquid);
        }
      } else {
        if (opaqueVertexCount > 0) {
          setCommon(worldPbrOpaqueProg);
          bindPbrUniforms(worldPbrOpaqueProg);
          gl.drawArrays(gl.TRIANGLES, 0, opaqueVertexCount);
        }
        if (liquidVertexCount > 0 && worldPbrLiquidProg) {
          setCommon(worldPbrLiquidProg);
          bindPbrUniforms(worldPbrLiquidProg);
          gl.drawArrays(gl.TRIANGLES, opaqueVertexCount, liquidVertexCount);
        }
      }
      if (prepass) {
        gl.depthFunc(gl.LESS);
        gl.depthMask(true);
      }
      if (maskedVertexCount > 0) {
        gl.disable(gl.CULL_FACE);
        setCommon(worldPbrMaskedProg);
        bindPbrUniforms(worldPbrMaskedProg);
        gl.drawArrays(gl.TRIANGLES, solidAndLiquid, maskedVertexCount);
      }
    },
  };
}
