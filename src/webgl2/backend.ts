// WebGL2 implementation of the Renderer seam — full parity with webgpu/backend.ts
// including Upscaled texture atlases and Realtime Cook-Torrance GGX PBR shading.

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
import { CROSSHAIR_PATCH_NAME, createCrosshairPatch } from '../crosshair.js';
import { STBAR_SIDE_NAME, createStbarSidePatch } from '../stbar_side.js';
import { menuLumps } from '../m_menu.js';
import { wiLumps } from '../wi_stuff.js';
import { finaleLumps, finaleFlats } from '../f_finale.js';
import { borderLumps, borderFlats } from '../viewborder.js';
import type { Wad } from '../wad.js';
import type { Texture } from '../textures.js';
import { vertexStride, type LevelGeometry } from '../level.js';
import type { Renderer } from '../renderer.js';
import type { Quad } from '../hud2d.js';
import { SID_HUD, SID_WEAPON } from '../spriteid.js';
import { VIRT_W, VIRT_H, clipHudQuad } from '../view.js';
import { isLiquidFlat } from '../surfaceid.js';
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
  GLSL_HUD_PBR_HELPER,
  GLSL_PBR_SHADE_HELPERS,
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
} from '../christmas.js';
import { HOLIDAY_BANNER_PATCH_NAME, createHolidayBannerPlaceholderPatch } from '../christmas-greeting.js';

// ---- shaders --------------------------------------------------------------

const gbDecl = (gb: boolean): string =>
  gb ? 'layout(location=0) out vec4 fragColor; layout(location=1) out vec4 o_nd; layout(location=2) out uvec4 o_meta;' : 'out vec4 fragColor;';

const WORLD_VS = (gb: boolean): string => `#version 300 es
layout(location=0) in vec3 a_pos; layout(location=1) in vec2 a_uv;
layout(location=2) in float a_sector; layout(location=3) in float a_layer;
layout(location=4) in float a_lightMod;
${gb ? 'layout(location=5) in float a_surface;' : ''}   // packed surface kind|flags<<8 (surfaceid.ts)
uniform mat4 u_mvp;
out vec2 v_uv; flat out int v_sector; out float v_depth; flat out int v_layer; flat out int v_lightMod; out vec3 v_wpos;
${gb ? 'flat out int v_surface;' : ''}
void main(){ vec4 c=u_mvp*vec4(a_pos,1.0); gl_Position=c; v_uv=a_uv; v_sector=int(a_sector); v_depth=c.w; v_layer=int(a_layer); v_lightMod=int(round(a_lightMod)); v_wpos=a_pos; ${gb ? 'v_surface=int(a_surface);' : ''} }`;

const WORLD_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_texTrans;
uniform sampler2D u_sectorLight; uniform highp usampler2D u_colormap; uniform sampler2D u_palette;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
uniform sampler2DArray u_pbrNormalAtlas; uniform sampler2DArray u_pbrOrmAtlas; uniform sampler2DArray u_pbrEmiAtlas;
uniform sampler2D u_pbrInfo; uniform int u_usePbr; uniform int u_useWaterPbr;
uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
in vec2 v_uv; flat in int v_sector; in float v_depth; flat in int v_layer; flat in int v_lightMod; in vec3 v_wpos; ${gbDecl(gb)}
${gb ? 'flat in int v_surface;' : ''}
${GLSL_DOOM_SHADE_HELPERS}
${GLSL_PBR_SHADE_HELPERS}
void main(){
  vec3 dPdx = dFdx(v_wpos), dPdy = dFdy(v_wpos);
  ${gb ? 'vec3 nrm = normalize(cross(dPdx, dPdy));' : ''}
  vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);
  int L=int(texelFetch(u_texTrans,ivec2(v_layer,0),0).r);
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
  vec2 tiled = fract(v_uv);
  vec4 hdRect = texelFetch(u_hdInfo, ivec2(L * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(L * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);
  vec3 hdAlbedo = vec3(0.0);
  uvec2 idx = uvec2(0u);
  if(useHd) {
    vec2 sampleUV = hdRect.xy + tiled * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    if(hdTex.a < 0.5) discard;
    hdAlbedo = hdTex.rgb;
  } else {
    vec2 sz=texelFetch(u_texInfo,ivec2(L,0),0).xy;
    ivec2 texel=clamp(ivec2(fract(v_uv)*sz),ivec2(0),ivec2(sz)-ivec2(1));
    idx=texelFetch(u_atlas,ivec3(texel,L),0).rg;
    if(idx.g==0u) discard;
  }
  ${gb ? 'bool deferLiquid = (u_useWaterPbr != 0 && (v_surface & 8) != 0);' : 'bool deferLiquid = false;'}
  vec3 rgb;
  if(u_usePbr != 0 && !deferLiquid) {
    vec3 baseAlbedo = useHd ? hdAlbedo : texelFetch(u_palette, ivec2(int(idx.r), 0), 0).rgb;
    vec4 pRect = texelFetch(u_pbrInfo, ivec2(L * 2, 0), 0);
    vec4 pMeta = texelFetch(u_pbrInfo, ivec2(L * 2 + 1, 0), 0);
    if(${!gb} && pMeta.x >= 0.0 && (int(pMeta.y + 0.5) & PBR_FLAG_LIQUID) != 0) {
      rgb = shadeDoomLiquidPbr(baseAlbedo, v_wpos, v_depth, row, u_paletteRow);
    } else {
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
      vec3 V = normalize(u_pbrCamPos - v_wpos);
      vec3 N = perturbNormalWorld(cross(dPdx, dPdy), V, dPdx, dPdy, duvdx, duvdy, nSample);
      rgb = shadeDoomPbr(baseAlbedo, N, v_wpos, ormSample, emiSample, row, u_paletteRow, u_fixedMap == 1);
    }
  } else if(useHd) {
    rgb = applyDoomShade(hdAlbedo, row, u_paletteRow);
  } else {
    uint remap=texelFetch(u_colormap,ivec2(int(idx.r),row),0).r;
    rgb=texelFetch(u_palette,ivec2(int(remap),u_paletteRow),0).rgb;
  }
  fragColor=vec4(rgb,1.0);
  ${gb ? 'o_nd = vec4(nrm, v_depth); o_meta = uvec4(uvec2(tiled * 65535.0), uint(v_surface), 1u);' : ''}
}`;

const SKY_POLY_VS = `#version 300 es
layout(location=0) in vec3 a_pos;
uniform mat4 u_mvp;
void main(){ gl_Position=u_mvp*vec4(a_pos,1.0); }`;

const SKY_BG_VS = `#version 300 es
void main(){ vec2 p=vec2(gl_VertexID==1?3.0:-1.0, gl_VertexID==2?3.0:-1.0); gl_Position=vec4(p,1.0,1.0); }`;

const SKY_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp sampler2DArray;
uniform vec3 u_right,u_forward; uniform float u_tanHalfX,u_tanHalfY; uniform vec4 u_vpRect;
uniform int u_skyLayer,u_paletteRow;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform sampler2D u_palette;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
${gbDecl(gb)} const float PI=3.14159265359;
${GLSL_DOOM_SHADE_HELPERS}
void main(){
  vec2 uvVp=(gl_FragCoord.xy-u_vpRect.xy)/u_vpRect.zw;
  vec2 ndc=uvVp*2.0-1.0;
  vec2 sz=texelFetch(u_texInfo,ivec2(u_skyLayer,0),0).xy;
  vec3 fwdXZ=vec3(u_forward.x,0.0,u_forward.z);
  vec3 fwdH=fwdXZ/max(length(fwdXZ),1e-5);
  vec3 horiz=fwdH+u_right*(ndc.x*u_tanHalfX);
  float uu=fract(atan(-horiz.z,horiz.x)/(2.0*PI)*4.0);
  float texY=100.0-(ndc.y*160.0*u_tanHalfY+128.0*u_forward.y);
  float rawV=texY/sz.y;
  float vv=clamp(rawV,0.0,1.0);
  vec4 hdRect = texelFetch(u_hdInfo, ivec2(u_skyLayer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(u_skyLayer * 2 + 1, 0), 0);
  vec3 rgb;
  if(u_useUpscaled != 0 && hdMeta.x >= 0.0) {
    vec3 hdRgb = textureLod(u_hdAtlas, vec3(hdRect.xy + vec2(uu, vv) * hdRect.zw, hdMeta.x), 0.0).rgb;
    rgb = applyDoomPaletteTint(hdRgb, u_paletteRow);
  } else {
    ivec2 maxTexel=ivec2(sz)-ivec2(1);
    ivec2 texel=clamp(ivec2(int(floor(uu*sz.x)),int(floor(texY))),ivec2(0),maxTexel);
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,u_skyLayer),0).rg;
    rgb=texelFetch(u_palette,ivec2(int(idx.r),u_paletteRow),0).rgb;
    if(rawV<0.08){
      vec3 cap=vec3(0.0);
      for(int k=0;k<8;k++){
        uvec2 ci=texelFetch(u_atlas,ivec3(ivec2(int((float(k)+0.5)*0.125*sz.x),0),u_skyLayer),0).rg;
        cap+=texelFetch(u_palette,ivec2(int(ci.r),u_paletteRow),0).rgb;
      }
      rgb=mix(rgb,cap*0.125,smoothstep(0.08,-0.08,rawV));
    }
  }
  fragColor=vec4(rgb,1.0);
  ${gb ? 'o_nd = vec4(0.0, 0.0, 0.0, 20000.0); o_meta = uvec4(uint(uu * 65535.0), uint(vv * 65535.0), 0u, 0u);' : ''}
}`;

const SPRITE_VS = (gb: boolean): string => `#version 300 es
precision highp float;
layout(location=0) in vec3 a_pos; layout(location=1) in float a_layer;
layout(location=2) in float a_flip; layout(location=3) in float a_light;
uniform mat4 u_mvp; uniform vec3 u_camRight; uniform sampler2D u_texInfo;
uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
out vec2 v_uv; flat out float v_light; out float v_depth; flat out int v_layer;
out vec3 v_wpos; flat out int v_mirror; flat out int v_fullbright;
${gb ? 'flat out vec3 v_nrm; flat out int v_meta; flat out int v_type;' : ''}
void main(){
  int layer = int(a_layer);
  vec4 info=texelFetch(u_texInfo,ivec2(layer,0),0);
  vec2 size=info.xy; float leftOff=info.z, topOff=info.w;
  float extraTop = 0.0;
  if(u_useUpscaled != 0 && size.x > 0.0) {
    vec4 hdMeta = texelFetch(u_hdInfo, ivec2(layer * 2 + 1, 0), 0);
    if(hdMeta.x >= 0.0) {
      float scaleX = hdMeta.z / size.x;
      if(scaleX > 0.0) extraTop = max(0.0, hdMeta.w / scaleX - size.y);
    }
  }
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
  v_wpos=world; v_mirror=flags&1; v_fullbright=(a_light<0.0)?1:0;
  ${gb ? 'v_nrm=normalize(cross(u_camRight, vec3(0.0,1.0,0.0))); v_meta=((flags>>2)&7) | ((flags&1)<<3) | (((flags>>5)&7)<<4); v_type=(flags>>8)&255;' : ''}  // unit normal; category/type/flip -> rgba16uint meta
}`;

const SPRITE_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_colormap;
uniform sampler2D u_palette; uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
uniform vec3 u_camRight;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
uniform sampler2DArray u_pbrNormalAtlas; uniform sampler2DArray u_pbrOrmAtlas; uniform sampler2DArray u_pbrEmiAtlas;
uniform sampler2D u_pbrInfo; uniform int u_usePbr;
in vec2 v_uv; flat in float v_light; in float v_depth; flat in int v_layer;
in vec3 v_wpos; flat in int v_mirror; flat in int v_fullbright; ${gbDecl(gb)}
${gb ? 'flat in vec3 v_nrm; flat in int v_meta; flat in int v_type;' : ''}
${GLSL_DOOM_SHADE_HELPERS}
${GLSL_PBR_SHADE_HELPERS}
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
  vec3 hdAlbedo = vec3(0.0);
  uvec2 idx = uvec2(0u);
  if(useHd) {
    vec2 halfTexel = vec2(0.5) / max(hdMeta.zw, vec2(1.0));
    vec2 sampleUV = hdRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    if(hdTex.a < 0.5) discard;
    hdAlbedo = hdTex.rgb;
  } else {
    vec2 size=texelFetch(u_texInfo,ivec2(v_layer,0),0).xy;
    ivec2 texel=ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0)));
    idx=texelFetch(u_atlas,ivec3(texel,v_layer),0).rg;
    if(idx.g==0u) discard;
  }

  // Realtime PBR Render Packs: palette/HD albedo + per-sprite normal, ORM and
  // emissive maps, lit by the dynamic point lights (billboard-space normal).
  bool pbrActive = (u_usePbr != 0);
  vec3 pbrN = vec3(0.0, 0.0, 1.0);
  vec3 pbrOrm = vec3(1.0, 0.72, 0.0);
  vec3 pbrEmi = vec3(0.0);
  vec3 baseAlbedo = vec3(0.0);
  if(pbrActive) {
    baseAlbedo = useHd ? hdAlbedo : texelFetch(u_palette, ivec2(int(idx.r), 0), 0).rgb;
    vec4 pRect = texelFetch(u_pbrInfo, ivec2(v_layer * 2, 0), 0);
    vec4 pMeta = texelFetch(u_pbrInfo, ivec2(v_layer * 2 + 1, 0), 0);
    vec3 nSample = vec3(0.5, 0.5, 1.0);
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
    vec3 V = normalize(u_pbrCamPos - v_wpos);
    pbrN = perturbNormalSprite(u_camRight, V, v_mirror, nSample);
  }
  bool isFb = (v_fullbright != 0) || (u_fixedMap == 1);

  vec3 rgb;
  if(pbrActive) { rgb = shadeDoomPbr(baseAlbedo, pbrN, v_wpos, pbrOrm, pbrEmi, row, u_paletteRow, isFb); }
  else if(useHd) { rgb = applyDoomShade(hdAlbedo, row, u_paletteRow); }
  else {
    uint remap=texelFetch(u_colormap,ivec2(int(idx.r),row),0).r;
    rgb=texelFetch(u_palette,ivec2(int(remap),u_paletteRow),0).rgb;
  }
  fragColor=vec4(rgb,1.0);
  ${gb ? 'o_nd=vec4(v_nrm, v_depth); o_meta=uvec4(uvec2(clamp(v_uv,0.0,1.0)*65535.0), uint(v_type), uint(v_meta));' : ''}
}`;

const SPRITE_FUZZ_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo;
uniform sampler2D u_fuzzBg; uniform int u_fuzzTick;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
uniform int u_holidayMode;
in vec2 v_uv; flat in float v_light; in float v_depth; flat in int v_layer; ${gbDecl(gb)}
${gb ? 'flat in vec3 v_nrm; flat in int v_meta; flat in int v_type;' : ''}
const int FUZZ_DY[50] = int[50](${FUZZ_DY.join(', ')});
const float FUZZ_DARKEN[50] = float[50](${FUZZ_DARKEN.join(', ')});
void main(){
  vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);
  vec4 hdRect = texelFetch(u_hdInfo, ivec2(v_layer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(v_layer * 2 + 1, 0), 0);
  if(u_useUpscaled != 0 && hdMeta.x >= 0.0) {
    vec2 halfTexel = vec2(0.5) / max(hdMeta.zw, vec2(1.0));
    vec2 sampleUV = hdRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    if(hdTex.a < 0.5) discard;
  } else {
    vec2 size=texelFetch(u_texInfo,ivec2(v_layer,0),0).xy;
    ivec2 texel=ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0)));
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,v_layer),0).rg;
    if(idx.g==0u) discard;
  }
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
  vec3 rgb=bg*FUZZ_DARKEN[fuzzIdx];
  if(u_holidayMode != 0) {
    float spark = float((colHash ^ (vy * 2654435761u)) & 255u) / 255.0;
    vec3 tint = spark < 0.33 ? vec3(0.32, 0.44, 0.56) : (spark > 0.66 ? vec3(0.48, 0.14, 0.16) : vec3(0.18, 0.42, 0.24));
    rgb = clamp(rgb + tint * (0.20 + 0.22 * spark), vec3(0.0), vec3(1.0));
  }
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

const HUD_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 a_rect; layout(location=1) in vec4 a_meta;
uniform vec2 u_hudScale;
out vec2 v_uv; out vec2 v_virtPos;
flat out int v_layer; flat out int v_palRow; flat out int v_sid; flat out int v_cmapRow; flat out int v_fuzz;
void main(){
  vec2 corners[6]=vec2[6](vec2(0,0),vec2(1,0),vec2(1,1),vec2(0,0),vec2(1,1),vec2(0,1));
  vec2 corner=corners[gl_VertexID];
  vec2 px=a_rect.xy+corner*a_rect.zw;
  vec2 ndc=vec2((px.x/${VIRT_W}.0*2.0-1.0)*u_hudScale.x, (1.0-px.y/${VIRT_H}.0*2.0)*u_hudScale.y);
  gl_Position=vec4(ndc, 0.0, 1.0);
  int packedLayer=int(a_meta.x);
  int packedPal=int(a_meta.y);
  v_uv=vec2(corner.x, corner.y*a_meta.w);
  v_virtPos=px;
  v_layer=packedLayer&0xffff; v_sid=packedLayer>>16;
  v_palRow=packedPal&0xff; v_fuzz=(packedPal>>8)&1;
  v_cmapRow=int(a_meta.z);
}`;

const HUD_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_sizes; uniform sampler2D u_palette;
uniform highp usampler2D u_colormap; uniform uint u_fuzzTick;
uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;
uniform sampler2DArray u_pbrNormalAtlas; uniform sampler2DArray u_pbrOrmAtlas; uniform sampler2DArray u_pbrEmiAtlas;
uniform sampler2D u_pbrInfo; uniform int u_usePbr;
uniform float u_hudYaw; uniform float u_hudPlayerLight; uniform float u_hudExtraLight;
in vec2 v_uv; in vec2 v_virtPos;
flat in int v_layer; flat in int v_palRow; flat in int v_sid; flat in int v_cmapRow; flat in int v_fuzz; ${gbDecl(gb)}
${GLSL_DOOM_SHADE_HELPERS}
${GLSL_HUD_PBR_HELPER}
void main(){
  vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);
  vec4 hdRect = texelFetch(u_hdInfo, ivec2(v_layer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(v_layer * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);
  // PBR Render Packs shade metallic panels + weapons; fuzzed (Partial Invisibility)
  // and Invulnerability (COLORMAP row 32) weapon frames keep the vanilla paths.
  vec4 pRect = texelFetch(u_pbrInfo, ivec2(v_layer * 2, 0), 0);
  vec4 pMeta = texelFetch(u_pbrInfo, ivec2(v_layer * 2 + 1, 0), 0);
  bool shadePbr = (u_usePbr != 0 && v_fuzz == 0 && v_cmapRow != 32 && pMeta.x >= 0.0 && (int(pMeta.y + 0.5) & PBR_FLAG_HUD_SHADE) != 0);
  vec3 rgb;
  float alpha=1.0;
  if(shadePbr) {
    vec3 albedo0;
    if(useHd) {
      vec2 halfTexel = vec2(0.5) / max(hdMeta.zw, vec2(1.0));
      vec2 sampleUV = hdRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * hdRect.zw;
      vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
      if(hdTex.a < 0.5) discard;
      albedo0 = hdTex.rgb;
    } else {
      vec2 size=texelFetch(u_sizes,ivec2(v_layer,0),0).xy;
      uvec2 idx=texelFetch(u_atlas,ivec3(ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0))),v_layer),0).rg;
      if(idx.g==0u) discard;
      albedo0 = texelFetch(u_palette, ivec2(int(idx.r), 0), 0).rgb;
    }
    vec2 halfTexel = vec2(0.5) / max(pMeta.zw, vec2(1.0));
    vec2 pUv = pRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * pRect.zw;
    vec2 pDx = duvdx * pRect.zw;
    vec2 pDy = duvdy * pRect.zw;
    vec3 nSample = textureGrad(u_pbrNormalAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    vec3 ormSample = textureGrad(u_pbrOrmAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    vec3 emiSample = vec3(0.0);
    if((int(pMeta.y + 0.5) & PBR_FLAG_EMISSIVE) != 0) {
      emiSample = textureGrad(u_pbrEmiAtlas, vec3(pUv, pMeta.x), pDx, pDy).rgb;
    }
    // Weapon psprites carry their exact vanilla COLORMAP row (fullbright flash
    // frames = row 0); map it onto the PBR key light instead of the sector uniform.
    float rowLight = v_cmapRow >= 0 ? 1.0 - float(clamp(v_cmapRow, 0, 31)) / 31.0 : u_hudPlayerLight;
    rgb = shadeHudPbr(albedo0, nSample, ormSample, emiSample, v_uv, u_hudYaw, rowLight, u_hudExtraLight, v_sid == ${SID_WEAPON}, v_palRow);
  } else if(useHd && v_fuzz == 0) {
    vec2 halfTexel = vec2(0.5) / max(hdMeta.zw, vec2(1.0));
    vec2 sampleUV = hdRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    if(hdTex.a < 0.5) discard;
    rgb = v_cmapRow >= 0 ? applyDoomShade(hdTex.rgb, v_cmapRow, v_palRow) : applyDoomPaletteTint(hdTex.rgb, v_palRow);
  } else {
    vec2 size=texelFetch(u_sizes,ivec2(v_layer,0),0).xy;
    ivec2 texel=ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0)));
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,v_layer),0).rg;
    if(idx.g==0u) discard;
    int palIdx=int(idx.r);
    if(v_fuzz!=0){
      uvec2 cell=uvec2(max(floor(v_virtPos),vec2(0.0)));
      uint h=(cell.x*374761393u)^(cell.y*668265263u)^(u_fuzzTick*2147483647u);
      uint n=(h^(h>>13u))*1274126177u;
      float grain=float((n>>24u)&255u)/255.0;
      int darkRow=clamp(18+int(grain*14.0),18,31);
      palIdx=int(texelFetch(u_colormap,ivec2(palIdx,darkRow),0).r);
      alpha=0.28+grain*0.56;
    } else if(v_cmapRow>=0){
      palIdx=int(texelFetch(u_colormap,ivec2(palIdx,v_cmapRow),0).r);
    }
    rgb=texelFetch(u_palette,ivec2(palIdx,v_palRow),0).rgb;
  }
  fragColor=vec4(rgb,alpha);
  ${gb ? 'o_nd=vec4(0.0,0.0,0.0,0.0); o_meta=uvec4(uvec2(clamp(v_uv,0.0,1.0)*65535.0), 0u, uint(v_sid));' : ''}
}`;

// ---- backend --------------------------------------------------------------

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

export function createWebGL2Backend(
  canvas: HTMLCanvasElement,
  wad: Wad,
  opts: { postProcessFactory?: WebGL2PostProcessFactory } = {},
): Renderer {
  const gl: WebGL2RenderingContext = canvas.getContext('webgl2', { antialias: false, alpha: false })
    ?? (() => { throw new Error('WebGL2 not available in this browser'); })();

  const gb = !!opts.postProcessFactory;
  if (gb && !gl.getExtension('EXT_color_buffer_float')) {
    console.warn('EXT_color_buffer_float unavailable — post-process G-buffer may fail');
  }

  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const drawBuffersIndexed = gb ? gl.getExtension('OES_draw_buffers_indexed') : null;

  const playpal = wad.lump('PLAYPAL'), colormap = wad.lump('COLORMAP');
  const palRows = Math.floor(playpal.length / (256 * 3));
  const rgba = buildPaletteRGBA(playpal, 0, palRows);
  const palTex = dataTexture2D(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, 256, palRows, rgba);
  const cmapRows = Math.floor(colormap.length / 256);
  const cmapTex = dataTexture2D(gl, gl.R8UI, gl.RED_INTEGER, gl.UNSIGNED_BYTE, 256, cmapRows, colormap.subarray(0, 256 * cmapRows));

  const worldProg = createProgram(gl, WORLD_VS(gb), WORLD_FS(gb));
  const skyPolyProg = createProgram(gl, SKY_POLY_VS, SKY_FS(gb));
  const skyBgProg = createProgram(gl, SKY_BG_VS, SKY_FS(gb));
  const spriteProg = createProgram(gl, SPRITE_VS(gb), SPRITE_FS(gb));
  const spriteFuzzProg = createProgram(gl, SPRITE_VS(gb), SPRITE_FUZZ_FS(gb));
  const hudProg = createProgram(gl, HUD_VS, HUD_FS(gb));
  const bannerProg = createProgram(gl, BANNER_VS, BANNER_FS(gb));
  const christmasWireProg = createProgram(gl, GLSL_CHRISTMAS_WIRE_VS, GLSL_CHRISTMAS_WIRE_FS(gb));
  const christmasHaloProg = createProgram(gl, GLSL_CHRISTMAS_HALO_VS, GLSL_CHRISTMAS_HALO_FS(gb));
  const christmasSnowProg = createProgram(gl, GLSL_CHRISTMAS_SNOW_VS, GLSL_CHRISTMAS_SNOW_FS(gb));
  const U = (p: WebGLProgram, n: string): WebGLUniformLocation | null => gl.getUniformLocation(p, n);

  const wipe = createWebGL2Wipe(gl);
  const automapCtl = createAutomap(gl, gb);
  const postprocess = opts.postProcessFactory ? opts.postProcessFactory(gl) : null;

  const sprTex = spriteTextures(wad, initSpriteDefs(wad));
  const sprIndex = new Map<string, number>();
  for (let i = 0; i < sprTex.length; i++) sprIndex.set(sprTex[i].name, i);
  const weaponSet = new Set(weaponSpriteLumps());
  const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
  const maxAniso = anisoExt ? Math.min(8, gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number) : 1;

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

  const uploadPackedAtlasTexture = (
    layout: PackedAtlasLayout,
    bitmaps: Map<number, ImageBitmap>,
    clearColor?: string,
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
      if (anisoExt && maxAniso > 1) {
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
  let hudHdInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(1));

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
  let hudPbrInfoTex: WebGLTexture = makeInfoTex(createEmptyHdInfo(1));

  let currentWorldTextures: Texture[] = [];
  let currentSkyLayer = 0;
  let levelGen = 0;

  let upscaledWant = false;
  let upscaledEnabled = false;
  let upscaledStatus: UpscaledStatus = 'off';
  let upscaledKey: string | null = null;
  let upscaledSeq = 0;
  const upscaledListeners = new Set<(enabled: boolean, status: UpscaledStatus) => void>();
  const notifyUpscaled = (): void => { for (const fn of upscaledListeners) fn(upscaledEnabled, upscaledStatus); };

  let pbrWant = false;
  let pbrEnabled = false;
  let pbrStatus: PbrStatus = 'off';
  let pbrManifestUrl: string | null = null;
  let pbrCacheKey: string | null = null;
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
  let hudYaw = 0;
  let hudPlayerLight = 0.8;
  let hudExtraLight = 0;

  const buildSpriteInfoForLevel = (worldCount: number, spriteInfo: Float32Array<ArrayBuffer> | null): Float32Array<ArrayBuffer> => {
    const out = createEmptyHdInfo(worldCount + sprTex.length);
    if (spriteInfo) out.set(spriteInfo, worldCount * 8);
    return out;
  };

  const bindHd = (prog: WebGLProgram, hdTex: WebGLTexture | null, hdInfo: WebGLTexture): void => {
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D_ARRAY, hdTex ?? dummyHdTex); gl.uniform1i(U(prog, 'u_hdAtlas'), 6);
    gl.activeTexture(gl.TEXTURE7); gl.bindTexture(gl.TEXTURE_2D, hdInfo); gl.uniform1i(U(prog, 'u_hdInfo'), 7);
    gl.uniform1i(U(prog, 'u_useUpscaled'), upscaledEnabled ? 1 : 0);
  };

  const bindPbr = (prog: WebGLProgram, pbrSet: PbrGlSet | null, pbrInfo: WebGLTexture): void => {
    gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D_ARRAY, pbrSet?.normalTex ?? dummyPbrNrmTex); gl.uniform1i(U(prog, 'u_pbrNormalAtlas'), 8);
    gl.activeTexture(gl.TEXTURE9); gl.bindTexture(gl.TEXTURE_2D_ARRAY, pbrSet?.ormTex ?? dummyPbrOrmTex); gl.uniform1i(U(prog, 'u_pbrOrmAtlas'), 9);
    gl.activeTexture(gl.TEXTURE10); gl.bindTexture(gl.TEXTURE_2D_ARRAY, pbrSet?.emiTex ?? dummyPbrEmiTex); gl.uniform1i(U(prog, 'u_pbrEmiAtlas'), 10);
    gl.activeTexture(gl.TEXTURE11); gl.bindTexture(gl.TEXTURE_2D, pbrInfo); gl.uniform1i(U(prog, 'u_pbrInfo'), 11);
    gl.uniform1i(U(prog, 'u_usePbr'), pbrEnabled ? 1 : 0);
    gl.uniform3fv(U(prog, 'u_pbrCamPos'), pbrCamScratch);
    gl.uniform4fv(U(prog, 'u_pbrParams'), pbrParamsScratch);
    gl.uniform4fv(U(prog, 'u_pbrLightPosRad[0]'), pbrLightPosRadScratch);
    gl.uniform4fv(U(prog, 'u_pbrLightColInt[0]'), pbrLightColIntScratch);
  };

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
  const hudReqs: AssetRequest[] = [];
  { let hw = 1, hh = 1;
    const seen = new Set<string>();
    const imgs: { n: string; img: IndexedImage; cat: 'hud' | 'flats' | 'sprites' }[] = [];
    for (const n of hudPatchCandidates) {
      if (seen.has(n) || wad.checkNumForName(n) < 0) continue;
      seen.add(n);
      const img = decodePatch(wad.lump(n));
      hw = Math.max(hw, img.width); hh = Math.max(hh, img.height);
      imgs.push({ n, img, cat: weaponSet.has(n) ? 'sprites' : 'hud' });
    }
    for (const n of hudFlatCandidates) {
      if (seen.has(n) || wad.checkNumForName(n) < 0) continue;
      seen.add(n);
      const img = decodeFlat(wad.lump(n));
      hw = Math.max(hw, img.width); hh = Math.max(hh, img.height);
      imgs.push({ n, img, cat: 'flats' });
    }
    for (const ep of [
      { n: CROSSHAIR_PATCH_NAME, img: createCrosshairPatch() },
      { n: STBAR_SIDE_NAME, img: createStbarSidePatch() },
      { n: HOLIDAY_BANNER_PATCH_NAME, img: createHolidayBannerPlaceholderPatch() },
    ]) {
      if (seen.has(ep.n)) continue;
      seen.add(ep.n);
      hw = Math.max(hw, ep.img.width); hh = Math.max(hh, ep.img.height);
      imgs.push({ n: ep.n, img: ep.img, cat: 'hud' });
    }
    const hudAtlas = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, hudAtlas);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RG8UI, hw, hh, imgs.length);
    const sizes = new Float32Array(imgs.length * 4);
    for (let i = 0; i < imgs.length; i++) {
      const { n, img, cat } = imgs[i]; patchOf.set(n, img); hudLayerOf.set(n, i);
      hudReqs.push({ layer: i, category: cat, name: n });
      sizes[i * 4] = img.width; sizes[i * 4 + 1] = img.height;
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, img.width, img.height, 1, gl.RG_INTEGER, gl.UNSIGNED_BYTE, img.data);
    }
    var hudAtlasTex = hudAtlas, hudSizesTex = dataTexture2D(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, imgs.length, 1, sizes);
  }
  gl.deleteTexture(hudHdInfoTex);
  hudHdInfoTex = makeInfoTex(createEmptyHdInfo(hudReqs.length));
  gl.deleteTexture(hudPbrInfoTex);
  hudPbrInfoTex = makeInfoTex(createEmptyHdInfo(hudReqs.length));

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
        if (sprPacked.loadedCount === 0 && hudPacked.loadedCount === 0) return false;

        const hasWorldAssets = Boolean(
          (baseManifest && (Object.keys(baseManifest.categories.walls).length > 0 || Object.keys(baseManifest.categories.flats).length > 0)) ||
          (overlayManifest && (Object.keys(overlayManifest.categories.walls).length > 0 || Object.keys(overlayManifest.categories.flats).length > 0)),
        );

        cache.sharedSet = {
          key: cache.key,
          spriteTex: sprPacked.loadedCount > 0 ? uploadPackedAtlasTexture(sprPacked.layout, sprPacked.bitmaps, undefined, cache.nearestFilter) : null,
          spriteInfo: sprPacked.layout.infoData,
          hudTex: hudPacked.loadedCount > 0 ? uploadPackedAtlasTexture(hudPacked.layout, hudPacked.bitmaps, undefined, cache.nearestFilter) : null,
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

  async function loadWorldHdForCurrentLevel(cache: HdGlCache, gen: number): Promise<boolean> {
    if (currentWorldTextures.length === 0) return true;
    const shared = cache.sharedSet;
    if (!shared?.hasWorldAssets) {
      if (worldHdTex) { gl.deleteTexture(worldHdTex); worldHdTex = null; }
      worldHdKey = cache.key;
      gl.deleteTexture(worldHdInfoTex);
      worldHdInfoTex = makeInfoTex(createEmptyHdInfo(currentWorldTextures.length));
      gl.deleteTexture(spriteHdInfoTex);
      spriteHdInfoTex = makeInfoTex(buildSpriteInfoForLevel(currentWorldTextures.length, shared?.spriteInfo ?? null));
      return true;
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
    if (!packed || gen !== levelGen) return false;
    const nextTex = packed.loadedCount > 0 ? uploadPackedAtlasTexture(packed.layout, packed.bitmaps, undefined, cache.nearestFilter) : null;
    if (gen !== levelGen) { if (nextTex) gl.deleteTexture(nextTex); return false; }
    if (worldHdTex) gl.deleteTexture(worldHdTex);
    worldHdTex = nextTex;
    worldHdKey = cache.key;
    gl.deleteTexture(worldHdInfoTex);
    worldHdInfoTex = makeInfoTex(packed.layout.infoData);
    gl.deleteTexture(spriteHdInfoTex);
    spriteHdInfoTex = makeInfoTex(buildSpriteInfoForLevel(currentWorldTextures.length, shared.spriteInfo));
    return true;
  }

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
        const hudPbrReqs: PbrAssetRequest[] = hudReqs.map((r) => ({
          layer: r.layer,
          category: r.category,
          name: r.name,
          hudShade: weaponSet.has(r.name) || METALLIC_HUD_PANELS.has(r.name),
        }));
        const [sprPacked, hudPacked] = await Promise.all([
          loadAndPackPbrLayered(sprTex.length, sprReqs, baseLoader, overlayLoader),
          loadAndPackPbrLayered(hudReqs.length, hudPbrReqs, baseLoader, overlayLoader),
        ]);
        if (!sprPacked || sprPacked.loadedCount === 0 || !hudPacked) return false;

        cache.spriteSet = {
          key: cache.key,
          normalTex: uploadPackedAtlasTexture(sprPacked.layout, sprPacked.normalBitmaps, '#8080ff'),
          ormTex: uploadPackedAtlasTexture(sprPacked.layout, sprPacked.ormBitmaps, '#ffc000'),
          emiTex: sprPacked.emissiveCount > 0
            ? uploadPackedAtlasTexture(sprPacked.layout, sprPacked.emissiveBitmaps, '#000000')
            : makeSolidArrayTex(0, 0, 0, 255),
          infoData: sprPacked.layout.infoData,
        };
        cache.hudSet = {
          key: cache.key,
          normalTex: uploadPackedAtlasTexture(hudPacked.layout, hudPacked.normalBitmaps, '#8080ff'),
          ormTex: uploadPackedAtlasTexture(hudPacked.layout, hudPacked.ormBitmaps, '#ffc000'),
          emiTex: hudPacked.emissiveCount > 0
            ? uploadPackedAtlasTexture(hudPacked.layout, hudPacked.emissiveBitmaps, '#000000')
            : makeSolidArrayTex(0, 0, 0, 255),
          infoData: hudPacked.layout.infoData,
        };
        return true;
      })();
    }
    const ok = await cache.sharedPromise;
    if (!ok) cache.sharedPromise = null;
    return ok;
  }

  async function loadWorldPbrForCurrentLevel(cache: PbrGlCache, gen: number): Promise<boolean> {
    if (currentWorldTextures.length === 0) return true;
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
    if (!packed || packed.loadedCount === 0 || gen !== levelGen) return false;

    const normalTex = uploadPackedAtlasTexture(packed.layout, packed.normalBitmaps, '#8080ff');
    const ormTex = uploadPackedAtlasTexture(packed.layout, packed.ormBitmaps, '#ffc000');
    const emiTex = packed.emissiveCount > 0
      ? uploadPackedAtlasTexture(packed.layout, packed.emissiveBitmaps, '#000000')
      : makeSolidArrayTex(0, 0, 0, 255);
    if (gen !== levelGen) {
      gl.deleteTexture(normalTex);
      gl.deleteTexture(ormTex);
      gl.deleteTexture(emiTex);
      return false;
    }

    if (worldPbrSet) {
      gl.deleteTexture(worldPbrSet.normalTex);
      gl.deleteTexture(worldPbrSet.ormTex);
      gl.deleteTexture(worldPbrSet.emiTex);
    }
    worldPbrSet = { key: cache.key, normalTex, ormTex, emiTex, infoData: packed.layout.infoData };
    gl.deleteTexture(worldPbrInfoTex);
    worldPbrInfoTex = makeInfoTex(packed.layout.infoData);
    gl.deleteTexture(spritePbrInfoTex);
    spritePbrInfoTex = makeInfoTex(buildSpriteInfoForLevel(currentWorldTextures.length, cache.spriteSet?.infoData ?? null));
    return true;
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
    const prevKey = upscaledKey;
    upscaledKey = cache.key;

    if (upscaledEnabled && upscaledStatus === 'on' && prevKey === cache.key && (currentWorldTextures.length === 0 || worldHdKey === cache.key)) {
      return true;
    }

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

    const shared = cache.sharedSet!;
    gl.deleteTexture(hudHdInfoTex);
    hudHdInfoTex = makeInfoTex(shared.hudInfo);

    if (currentWorldTextures.length > 0 && worldHdKey !== cache.key) {
      const worldOk = await loadWorldHdForCurrentLevel(cache, levelGen);
      if (seq !== upscaledSeq || !upscaledWant) return false;
      if (!worldOk) {
        upscaledEnabled = false;
        upscaledStatus = 'error';
        notifyUpscaled();
        return false;
      }
    } else if (currentWorldTextures.length > 0) {
      gl.deleteTexture(spriteHdInfoTex);
      spriteHdInfoTex = makeInfoTex(buildSpriteInfoForLevel(currentWorldTextures.length, shared.spriteInfo));
    }

    if (seq !== upscaledSeq || !upscaledWant) return false;
    upscaledEnabled = true;
    upscaledStatus = 'on';
    notifyUpscaled();
    return true;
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
      const prevKey = pbrCacheKey;
      pbrManifestUrl = url;
      pbrCacheKey = cache.key;

      if (pbrEnabled && pbrStatus === 'on' && prevKey === cache.key && (currentWorldTextures.length === 0 || worldPbrSet?.key === cache.key)) {
        return true;
      }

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

      if (currentWorldTextures.length > 0 && worldPbrSet?.key !== cache.key) {
        const worldOk = await loadWorldPbrForCurrentLevel(cache, levelGen);
        if (seq !== pbrSeq || !pbrWant) return false;
        if (!worldOk) {
          pbrEnabled = false;
          pbrStatus = 'error';
          notifyPbr();
          return false;
        }
      } else if (currentWorldTextures.length > 0) {
        gl.deleteTexture(spritePbrInfoTex);
        spritePbrInfoTex = makeInfoTex(buildSpriteInfoForLevel(currentWorldTextures.length, cache.spriteSet?.infoData ?? null));
      }

      const hudSet = cache.hudSet;
      if (hudSet) {
        gl.deleteTexture(hudPbrInfoTex);
        hudPbrInfoTex = makeInfoTex(hudSet.infoData);
      }

      pbrEnabled = true;
      pbrStatus = 'on';
      notifyPbr();
      return true;
    },
    onChange(listener) {
      pbrListeners.add(listener);
      return () => { pbrListeners.delete(listener); };
    },
  };

  let atlas: WebGLTexture | null = null, texInfo: WebGLTexture | null = null;
  let sectorLightTex: WebGLTexture | null = null, texTransTex: WebGLTexture | null = null;
  let worldVao: WebGLVertexArrayObject | null = null, worldVbo: WebGLBuffer | null = null;
  let skyVao: WebGLVertexArrayObject | null = null, skyVbo: WebGLBuffer | null = null;
  let vertexCount = 0, skyVertexCount = 0, layerCount = 0, sectorCount = 0, spriteLayerOffset = 0;
  let width = 0, height = 0;
  let vpX = 0, vpY = 0, vpW = 1, vpH = 1;
  let baseVpX = 0, baseVpY = 0, baseVpW = 1, baseVpH = 1;
  let hudScaleX = 1, hudScaleY = 1, fuzzTick = 0;

  let gFbo: WebGLFramebuffer | null = null;
  let gColorTex: WebGLTexture | null = null, gNdTex: WebGLTexture | null = null, gUvTex: WebGLTexture | null = null, gDepthRb: WebGLRenderbuffer | null = null;
  // Snapshot of the rendered opaque scene colour, sampled by MF_SHADOW fuzz sprites.
  let fuzzBgTex: WebGLTexture | null = null;

  const emptyVao = gl.createVertexArray()!;
  const spriteVao = gl.createVertexArray()!;
  const spriteVbo = gl.createBuffer()!;
  const hudVao = gl.createVertexArray()!;
  const hudVbo = gl.createBuffer()!;
  const christmasWireVao = gl.createVertexArray()!;
  const christmasWireVbo = gl.createBuffer()!;
  let christmasWireCount = 0;
  const christmasHaloVao = gl.createVertexArray()!;
  const christmasHaloVbo = gl.createBuffer()!;
  let christmasHaloCount = 0;
  const christmasSnowVao = gl.createVertexArray()!;
  const christmasSnowVbo = gl.createBuffer()!;
  let christmasSnowCount = 0;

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
    clipZeroToOne: false,
    patchOf,
    get width() { return width; },
    get height() { return height; },
    automap: automapCtl,
    postProcess: postprocess ?? undefined,
    upscaled,
    pbr,
    setPbrLighting(camPos, lightPosRad, lightColInt, lightCount, timeSec, yawRad = 0, playerLight = 0.8, extraLight = 0) {
      pbrCamScratch[0] = camPos[0];
      pbrCamScratch[1] = camPos[1];
      pbrCamScratch[2] = camPos[2];
      const n = Math.min(lightCount, MAX_PBR_LIGHTS);
      pbrParamsScratch[0] = n;
      pbrParamsScratch[1] = timeSec;
      pbrParamsScratch[2] = pbrEnabled ? 1 : 0;
      pbrParamsScratch[3] = 0;
      if (n > 0) {
        pbrLightPosRadScratch.set(lightPosRad.subarray(0, n * 4), 0);
        pbrLightColIntScratch.set(lightColInt.subarray(0, n * 4), 0);
      }
      hudYaw = yawRad;
      hudPlayerLight = playerLight;
      hudExtraLight = extraLight;
    },
    setChristmasMode(enabled: boolean, retroStyle = false) {
      christmasMode = enabled;
      christmasRetro = retroStyle;
    },
    setHolidayBanner(bannerCanvas: HTMLCanvasElement | null, nearestFilter = false) {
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
    },
    drawChristmasEffects(mvp, cameraRight, cameraUp, timeSec, opts) {
      const showLights = opts?.wallLights ?? true;
      const showSnow = opts?.outdoorSnow ?? true;
      const retro = opts?.retroStyle ?? christmasRetro;
      if (!showLights && !showSnow) return;

      gl.viewport(vpX, height - vpY - vpH, vpW, vpH);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.disable(gl.CULL_FACE);

      if (showLights && christmasWireCount > 0) {
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.useProgram(christmasWireProg);
        gl.uniformMatrix4fv(U(christmasWireProg, 'u_mvp'), false, mvp);
        gl.uniform1f(U(christmasWireProg, 'u_time'), timeSec);
        gl.bindVertexArray(christmasWireVao);
        gl.drawArrays(gl.TRIANGLES, 0, christmasWireCount);
      }

      const canBlend = !gb || Boolean(drawBuffersIndexed);
      const beginTransparentPass = (additive: boolean): void => {
        gl.depthMask(false);
        if (gb && drawBuffersIndexed) {
          drawBuffersIndexed.enableiOES(gl.BLEND, 0);
          drawBuffersIndexed.disableiOES(gl.BLEND, 1);
          drawBuffersIndexed.disableiOES(gl.BLEND, 2);
          drawBuffersIndexed.colorMaskiOES?.(1, false, false, false, false);
          drawBuffersIndexed.colorMaskiOES?.(2, false, false, false, false);
          if (additive) gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        } else if (gb) {
          gl.disable(gl.BLEND);
        } else {
          gl.enable(gl.BLEND);
          if (additive) gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        }
      };
      const endTransparentPass = (): void => {
        if (gb && drawBuffersIndexed) {
          drawBuffersIndexed.disableiOES(gl.BLEND, 0);
          drawBuffersIndexed.colorMaskiOES?.(1, true, true, true, true);
          drawBuffersIndexed.colorMaskiOES?.(2, true, true, true, true);
        }
        gl.disable(gl.BLEND);
        gl.depthMask(true);
      };

      if (showLights && christmasHaloCount > 0) {
        beginTransparentPass(true);
        gl.useProgram(christmasHaloProg);
        gl.uniformMatrix4fv(U(christmasHaloProg, 'u_mvp'), false, mvp);
        gl.uniform3f(U(christmasHaloProg, 'u_camRight'), cameraRight[0], cameraRight[1], cameraRight[2]);
        gl.uniform3f(U(christmasHaloProg, 'u_camUp'), cameraUp[0], cameraUp[1], cameraUp[2]);
        gl.uniform1f(U(christmasHaloProg, 'u_time'), timeSec);
        gl.uniform1i(U(christmasHaloProg, 'u_cutoutOnly'), canBlend ? 0 : 1);
        gl.bindVertexArray(christmasHaloVao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, christmasHaloCount);
        endTransparentPass();
      }

      if (showSnow && christmasSnowCount > 0) {
        beginTransparentPass(false);
        gl.useProgram(christmasSnowProg);
        gl.uniformMatrix4fv(U(christmasSnowProg, 'u_mvp'), false, mvp);
        gl.uniform3f(U(christmasSnowProg, 'u_camRight'), cameraRight[0], cameraRight[1], cameraRight[2]);
        gl.uniform3f(U(christmasSnowProg, 'u_camUp'), cameraUp[0], cameraUp[1], cameraUp[2]);
        gl.uniform1f(U(christmasSnowProg, 'u_time'), timeSec);
        gl.uniform1f(U(christmasSnowProg, 'u_retroMode'), retro ? 1.0 : 0.0);
        gl.uniform1i(U(christmasSnowProg, 'u_cutoutOnly'), canBlend ? 0 : 1);
        gl.bindVertexArray(christmasSnowVao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, christmasSnowCount);
        endTransparentPass();
      }

      gl.bindVertexArray(null);
    },
    spriteLayerOf(name) { const i = sprIndex.get(name); return i === undefined ? undefined : spriteLayerOffset + i; },
    resize,
    setLevel(geo, sectors) {
      levelGen++;
      sectorCount = sectors; layerCount = geo.textures.length; spriteLayerOffset = geo.textures.length;
      vertexCount = geo.count;
      skyVertexCount = geo.skyCount;
      currentWorldTextures = geo.textures;
      currentSkyLayer = geo.skyLayer;
      if (worldHdTex) { gl.deleteTexture(worldHdTex); worldHdTex = null; }
      worldHdKey = null;
      const activeHdCache = upscaledKey ? hdCaches.get(upscaledKey) ?? null : null;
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
      const activeSprPbrInfo = pbrCacheKey ? (pbrCaches.get(pbrCacheKey)?.spriteSet?.infoData ?? null) : null;
      gl.deleteTexture(worldPbrInfoTex);
      worldPbrInfoTex = makeInfoTex(createEmptyHdInfo(geo.textures.length));
      gl.deleteTexture(spritePbrInfoTex);
      spritePbrInfoTex = makeInfoTex(buildSpriteInfoForLevel(geo.textures.length, activeSprPbrInfo));

      makeAtlas([...geo.textures, ...sprTex]);
      if (upscaledWant && activeHdCache) {
        const gen = levelGen;
        const targetCache = activeHdCache;
        void ensureSharedHdLoaded(targetCache).then((ok) => {
          if (ok && upscaledWant && upscaledKey === targetCache.key && gen === levelGen) {
            void loadWorldHdForCurrentLevel(targetCache, gen);
          }
        });
      }
      if (pbrWant && pbrCacheKey) {
        const gen = levelGen;
        const targetCache = pbrCaches.get(pbrCacheKey);
        if (targetCache) {
          void ensureSharedPbrLoaded(targetCache).then((ok) => {
            if (ok && pbrWant && pbrCacheKey === targetCache.key && gen === levelGen) {
              void loadWorldPbrForCurrentLevel(targetCache, gen);
            }
          });
        }
      }
      // Upload Christmas 3D wall light strands + outdoor snow buffers once per level
      christmasWireCount = geo.christmas.wallLights.wireVertexCount;
      gl.bindVertexArray(christmasWireVao); gl.bindBuffer(gl.ARRAY_BUFFER, christmasWireVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.christmas.wallLights.wireVertices, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 12);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 24);
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, CHRISTMAS_WIRE_STRIDE, 28);

      christmasHaloCount = geo.christmas.wallLights.haloCount;
      gl.bindVertexArray(christmasHaloVao); gl.bindBuffer(gl.ARRAY_BUFFER, christmasHaloVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.christmas.wallLights.haloInstances, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribDivisor(0, 1); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, CHRISTMAS_HALO_STRIDE, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribDivisor(1, 1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, CHRISTMAS_HALO_STRIDE, 16);

      christmasSnowCount = geo.christmas.snow.count;
      gl.bindVertexArray(christmasSnowVao); gl.bindBuffer(gl.ARRAY_BUFFER, christmasSnowVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.christmas.snow.instances, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribDivisor(0, 1); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, CHRISTMAS_SNOW_STRIDE, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribDivisor(1, 1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, CHRISTMAS_SNOW_STRIDE, 16);
      gl.bindVertexArray(null);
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
      if (!skyVao) { skyVao = gl.createVertexArray(); skyVbo = gl.createBuffer(); }
      gl.bindVertexArray(skyVao); gl.bindBuffer(gl.ARRAY_BUFFER, skyVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.skyVertices, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
      gl.bindVertexArray(null);
      const trans = new Uint32Array(layerCount); for (let i = 0; i < layerCount; i++) trans[i] = i;
      if (texTransTex) gl.deleteTexture(texTransTex);
      texTransTex = dataTexture2D(gl, gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT, layerCount, 1, trans);
      if (sectorLightTex) gl.deleteTexture(sectorLightTex);
      sectorLightTex = dataTexture2D(gl, gl.R32F, gl.RED, gl.FLOAT, sectorCount, 1, new Float32Array(sectorCount));
    },
    updateGeometry(geo) {
      vertexCount = geo.count;
      skyVertexCount = geo.skyCount;
      gl.bindVertexArray(worldVao); gl.bindBuffer(gl.ARRAY_BUFFER, worldVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.vertices, gl.STATIC_DRAW);
      gl.bindVertexArray(skyVao); gl.bindBuffer(gl.ARRAY_BUFFER, skyVbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.skyVertices, gl.STATIC_DRAW);
      gl.bindVertexArray(null);
    },
    setGamma(level) {
      const gRgba = buildPaletteRGBA(playpal, level, palRows);
      gl.bindTexture(gl.TEXTURE_2D, palTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, palRows, gl.RGBA, gl.UNSIGNED_BYTE, gRgba);
    },
    setViewRect(vx, vy, vw, vh) {
      if (width <= 0 || height <= 0) return;
      const boxW = width * hudScaleX;
      const boxH = height * hudScaleY;
      const boxX = (width - boxW) * 0.5;
      const boxY = (height - boxH) * 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.round(boxX + (vx / 320) * boxW)));
      const y0 = Math.max(0, Math.min(height - 1, Math.round(boxY + (vy / 200) * boxH)));
      const x1 = Math.max(x0 + 1, Math.min(width, Math.round(boxX + ((vx + vw) / 320) * boxW)));
      const y1 = Math.max(y0 + 1, Math.min(height, Math.round(boxY + ((vy + vh) / 200) * boxH)));
      vpX = x0; vpY = y0; vpW = x1 - x0; vpH = y1 - y0;
      const glY = height - y1;
      gl.enable(gl.SCISSOR_TEST);
      gl.viewport(x0, glY, x1 - x0, y1 - y0);
      gl.scissor(x0, glY, x1 - x0, y1 - y0);
    },
    resetViewRect() {
      gl.disable(gl.SCISSOR_TEST);
      vpX = baseVpX; vpY = baseVpY; vpW = baseVpW; vpH = baseVpH;
      gl.viewport(0, 0, width, height);
    },
    isMelting: () => wipe.melting(),
    requestWipe: () => wipe.request(),
    beginFrame(clearMagenta) {
      if (postprocess) {
        wipe.capture();
        gl.bindFramebuffer(gl.FRAMEBUFFER, gFbo);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      } else {
        wipe.beginScene();
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      if (postprocess) {
        // Colour: magenta/black; normal/depth: zero (non-world/UI outside 3D viewport); uv: zero.
        gl.clearBufferfv(gl.COLOR, 0, [clearMagenta ? 1 : 0, 0, clearMagenta ? 1 : 0, 1]);
        gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
        gl.clearBufferuiv(gl.COLOR, 2, [0, 0, 0, 0]); // integer meta target
        gl.clearBufferfv(gl.DEPTH, 0, [1]);
      } else {
        gl.clearColor(clearMagenta ? 1 : 0, 0, clearMagenta ? 1 : 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }
    },
    setViewport(x, y, w, h, sx, sy, tick) {
      vpX = x; vpY = y; vpW = w; vpH = h;
      baseVpX = x; baseVpY = y; baseVpW = w; baseVpH = h;
      hudScaleX = sx; hudScaleY = sy; fuzzTick = tick >>> 0;
    },
    hudBeginFrame: () => {},
    drawSky(mvp, right, _up, forward, tanHalfX, tanHalfY, skyLayer, paletteRow) {
      const glVpY = height - vpY - vpH;
      gl.viewport(vpX, glVpY, vpW, vpH);
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
      const setSkyUniforms = (prog: WebGLProgram): void => {
        gl.uniform3fv(U(prog, 'u_right'), right);
        gl.uniform3fv(U(prog, 'u_forward'), forward);
        gl.uniform1f(U(prog, 'u_tanHalfX'), tanHalfX);
        gl.uniform1f(U(prog, 'u_tanHalfY'), tanHalfY);
        gl.uniform4f(U(prog, 'u_vpRect'), vpX, glVpY, vpW, vpH);
        gl.uniform1i(U(prog, 'u_skyLayer'), skyLayer);
        gl.uniform1i(U(prog, 'u_paletteRow'), paletteRow);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas); gl.uniform1i(U(prog, 'u_atlas'), 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo); gl.uniform1i(U(prog, 'u_texInfo'), 1);
        gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex); gl.uniform1i(U(prog, 'u_palette'), 5);
        bindHd(prog, worldHdTex, worldHdInfoTex);
      };
      if (skyVertexCount > 0) {
        gl.depthFunc(gl.LESS); gl.depthMask(true);
        gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW);
        gl.useProgram(skyPolyProg);
        gl.uniformMatrix4fv(U(skyPolyProg, 'u_mvp'), false, mvp);
        setSkyUniforms(skyPolyProg);
        gl.bindVertexArray(skyVao); gl.drawArrays(gl.TRIANGLES, 0, skyVertexCount);
        gl.disable(gl.CULL_FACE);
      }
      gl.depthFunc(gl.LEQUAL); gl.depthMask(false);
      gl.useProgram(skyBgProg);
      setSkyUniforms(skyBgProg);
      gl.bindVertexArray(emptyVao); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.depthMask(true); gl.depthFunc(gl.LESS);
    },
    drawWorld(mvp, paletteRow, fixedMap, extralight, sectorLight, texTrans) {
      gl.viewport(vpX, height - vpY - vpH, vpW, vpH);
      gl.bindTexture(gl.TEXTURE_2D, sectorLightTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sectorCount, 1, gl.RED, gl.FLOAT, sectorLight);
      gl.bindTexture(gl.TEXTURE_2D, texTransTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, layerCount, 1, gl.RED_INTEGER, gl.UNSIGNED_INT, texTrans);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
      gl.useProgram(worldProg);
      gl.uniformMatrix4fv(U(worldProg, 'u_mvp'), false, mvp);
      gl.uniform1i(U(worldProg, 'u_fixedMap'), fixedMap); gl.uniform1i(U(worldProg, 'u_paletteRow'), paletteRow); gl.uniform1f(U(worldProg, 'u_extralight'), extralight);
      bindWorldTextures(worldProg);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, texTransTex); gl.uniform1i(U(worldProg, 'u_texTrans'), 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, sectorLightTex); gl.uniform1i(U(worldProg, 'u_sectorLight'), 3);
      bindHd(worldProg, worldHdTex, worldHdInfoTex);
      bindPbr(worldProg, worldPbrSet, worldPbrInfoTex);
      gl.uniform1i(U(worldProg, 'u_useWaterPbr'), postprocess?.isWaterPbrEnabled() ? 1 : 0);
      gl.bindVertexArray(worldVao); gl.drawArrays(gl.TRIANGLES, 0, vertexCount);
      lastMvp = mvp; lastPalRow = paletteRow; lastFixed = fixedMap; lastExtra = extralight;
    },
    drawSprites(inst, opaqueCount, fuzzCount, cameraRight, fuzzTick) {
      const total = opaqueCount + fuzzCount;
      if (total <= 0) return;
      gl.viewport(vpX, height - vpY - vpH, vpW, vpH);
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
        const activeSprHdTex = upscaledKey ? (hdCaches.get(upscaledKey)?.sharedSet?.spriteTex ?? null) : null;
        bindHd(spriteProg, activeSprHdTex, spriteHdInfoTex);
        const activeSpritePbr = pbrCacheKey ? (pbrCaches.get(pbrCacheKey)?.spriteSet ?? null) : null;
        bindPbr(spriteProg, activeSpritePbr, spritePbrInfoTex);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, opaqueCount);
      }

      if (fuzzCount > 0) {
        // Snapshot current FBO COLOR_ATTACHMENT0 (gColorTex in post-process, or
        // wipe's sceneTex in plain mode), then draw MF_SHADOW fuzz sprites with
        // depthMask(false) and no blending so they refract the scene behind them
        // without erasing behind-actors or requiring OES_draw_buffers_indexed.
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, fuzzBgTex);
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
        gl.uniform1i(U(spriteFuzzProg, 'u_holidayMode'), christmasMode ? 1 : 0);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas); gl.uniform1i(U(spriteFuzzProg, 'u_atlas'), 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo); gl.uniform1i(U(spriteFuzzProg, 'u_texInfo'), 1);
        const activeSprHdTex = upscaledKey ? (hdCaches.get(upscaledKey)?.sharedSet?.spriteTex ?? null) : null;
        bindHd(spriteFuzzProg, activeSprHdTex, spriteHdInfoTex);
        gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, fuzzBgTex); gl.uniform1i(U(spriteFuzzProg, 'u_fuzzBg'), 8);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, fuzzCount);
        gl.depthMask(true);
      }

      for (let i = 0; i < 4; i++) gl.vertexAttribDivisor(i, 0);
      gl.bindVertexArray(null);
    },
    drawAutomap() {
      gl.viewport(vpX, height - vpY - vpH, vpW, vpH);
      automapCtl.draw();
    },
    drawHud(quads, paletteRow) {
      if (quads.length === 0) return;
      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
      const canBlend = !gb || Boolean(drawBuffersIndexed);
      if (drawBuffersIndexed) {
        drawBuffersIndexed.enableiOES(gl.BLEND, 0);
        drawBuffersIndexed.disableiOES(gl.BLEND, 1);
        drawBuffersIndexed.disableiOES(gl.BLEND, 2);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      } else if (gb) {
        gl.disable(gl.BLEND);
      } else {
        gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }

      const activeHudHdTex = upscaledKey ? (hdCaches.get(upscaledKey)?.sharedSet?.hudTex ?? null) : null;
      const activeHudPbr = pbrCacheKey ? (pbrCaches.get(pbrCacheKey)?.hudSet ?? null) : null;

      const flushAtlasBatch = (batch: Quad[]): void => {
        if (batch.length === 0) return;
        let n = 0;
        const data = new Float32Array(batch.length * 8);
        for (const q of batch) {
          const layer = hudLayerOf.get(q.name); const img = patchOf.get(q.name);
          if (layer === undefined || !img) continue;
          const w = q.w ?? img.width;
          const h = q.h ?? img.height;
          const clipped = clipHudQuad(
            q.x - img.leftOffset * (w / img.width),
            q.y - img.topOffset * (h / img.height),
            w,
            h,
            q.clipBottom,
          );
          if (!clipped) continue;
          const o = n * 8;
          data[o] = clipped.x; data[o + 1] = clipped.y; data[o + 2] = clipped.w; data[o + 3] = clipped.h;
          data[o + 4] = layer | ((q.sid ?? SID_HUD) << 16);
          data[o + 5] = (paletteRow & 0xff) | (q.fuzz ? 256 : 0);
          data[o + 6] = q.cmapRow ?? -1;
          data[o + 7] = clipped.vMax;
          n++;
        }
        if (n === 0) return;
        gl.bindVertexArray(hudVao); gl.bindBuffer(gl.ARRAY_BUFFER, hudVbo);
        gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, n * 8), gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribDivisor(0, 1); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribDivisor(1, 1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
        gl.useProgram(hudProg);
        gl.uniform2f(U(hudProg, 'u_hudScale'), hudScaleX, hudScaleY);
        gl.uniform1ui(U(hudProg, 'u_fuzzTick'), fuzzTick);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, hudAtlasTex); gl.uniform1i(U(hudProg, 'u_atlas'), 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, hudSizesTex); gl.uniform1i(U(hudProg, 'u_sizes'), 1);
        gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, cmapTex); gl.uniform1i(U(hudProg, 'u_colormap'), 4);
        gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex); gl.uniform1i(U(hudProg, 'u_palette'), 5);
        bindHd(hudProg, activeHudHdTex, hudHdInfoTex);
        gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D_ARRAY, activeHudPbr?.normalTex ?? dummyPbrNrmTex); gl.uniform1i(U(hudProg, 'u_pbrNormalAtlas'), 8);
        gl.activeTexture(gl.TEXTURE9); gl.bindTexture(gl.TEXTURE_2D_ARRAY, activeHudPbr?.ormTex ?? dummyPbrOrmTex); gl.uniform1i(U(hudProg, 'u_pbrOrmAtlas'), 9);
        gl.activeTexture(gl.TEXTURE10); gl.bindTexture(gl.TEXTURE_2D_ARRAY, activeHudPbr?.emiTex ?? dummyPbrEmiTex); gl.uniform1i(U(hudProg, 'u_pbrEmiAtlas'), 10);
        gl.activeTexture(gl.TEXTURE11); gl.bindTexture(gl.TEXTURE_2D, hudPbrInfoTex); gl.uniform1i(U(hudProg, 'u_pbrInfo'), 11);
        gl.uniform1i(U(hudProg, 'u_usePbr'), pbrEnabled ? 1 : 0);
        gl.uniform1f(U(hudProg, 'u_hudYaw'), hudYaw);
        gl.uniform1f(U(hudProg, 'u_hudPlayerLight'), hudPlayerLight);
        gl.uniform1f(U(hudProg, 'u_hudExtraLight'), hudExtraLight);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, n);
        for (let i = 0; i < 2; i++) gl.vertexAttribDivisor(i, 0);
      };

      let run: Quad[] = [];
      for (const q of quads) {
        if (q.name === HOLIDAY_BANNER_PATCH_NAME && holidayBannerTex) {
          flushAtlasBatch(run);
          run = [];
          const img = patchOf.get(q.name);
          const w = q.w ?? img?.width ?? 256;
          const h = q.h ?? img?.height ?? 58;
          gl.useProgram(bannerProg);
          gl.uniform4f(U(bannerProg, 'u_rect'), q.x, q.y, w, h);
          gl.uniform2f(U(bannerProg, 'u_hudScale'), hudScaleX, hudScaleY);
          gl.uniform1i(U(bannerProg, 'u_palRow'), paletteRow & 0xff);
          gl.uniform1i(U(bannerProg, 'u_cutoutOnly'), canBlend ? 0 : 1);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, holidayBannerTex); gl.uniform1i(U(bannerProg, 'u_bannerTex'), 0);
          gl.bindVertexArray(emptyVao);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
        } else {
          run.push(q);
        }
      }
      flushAtlasBatch(run);
      gl.bindVertexArray(null);
      gl.disable(gl.BLEND);
    },
    present: (dtMs) => {
      if (postprocess) postprocess.render(wipe.sceneFramebuffer(), width, height, dtMs);
      wipe.present(dtMs);
      gl.flush();
    },
  };
}
