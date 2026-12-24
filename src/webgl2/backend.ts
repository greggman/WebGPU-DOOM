// WebGL2 implementation of the Renderer seam — full parity with webgpu/backend.ts.
// Everything the Render Packs add (upscaled atlases, PBR, Christmas) is in packs.ts,
// which the lite build (`import.meta.LITE`) leaves out.

import { dataTexture2D } from './glutil.js';
import {
  GLSL_WORLD_ROW, SPRITE_VS, WORLD_VS, createCachedProg, gbDecl, type CachedProg,
} from './shaders.js';
import { createPackRenderer } from './packs.js';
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
import { GLSL_DOOM_SHADE_HELPERS, type AssetRequest } from '../upscaled.js';
import { GLSL_HUD_PBR_HELPER } from '../pbr.js';
import { HOLIDAY_BANNER_PATCH_NAME, createHolidayBannerPlaceholderPatch } from '../christmas-greeting.js';

// ---- shaders --------------------------------------------------------------

// Classic + Retro Upscale world fragment shader (zero PBR/liquid register pressure).
const WORLD_CLASSIC_FS = (gb: boolean, masked: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_texTrans;
uniform sampler2D u_sectorLight; uniform highp usampler2D u_colormap; uniform sampler2D u_palette;
${import.meta.LITE ? '' : 'uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;'}
uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
in vec2 v_uv; flat in int v_sector; in float v_depth; flat in int v_layer; flat in int v_lightMod; ${gb ? 'in vec3 v_wpos; flat in int v_surface;' : ''} ${gbDecl(gb)}
${import.meta.LITE ? '' : GLSL_DOOM_SHADE_HELPERS}
void main(){
  ${gb ? 'vec3 nrm = normalize(cross(dFdx(v_wpos), dFdy(v_wpos)));' : ''}
  ${import.meta.LITE ? '' : 'vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);'}
  int L=int(texelFetch(u_texTrans,ivec2(v_layer,0),0).r);
  ${GLSL_WORLD_ROW}
  vec2 tiled = fract(v_uv);
  ${import.meta.LITE ? '' : `vec4 hdRect = texelFetch(u_hdInfo, ivec2(L * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(L * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);`}
  vec3 rgb;
  ${import.meta.LITE ? '' : `if(useHd) {
    vec2 sampleUV = hdRect.xy + tiled * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    ${masked ? 'if(hdTex.a < 0.5) discard;' : ''}
    rgb = applyDoomShade(hdTex.rgb, row, u_paletteRow);
  } else `}{
    vec2 sz=texelFetch(u_texInfo,ivec2(L,0),0).xy;
    ivec2 texel=clamp(ivec2(fract(v_uv)*sz),ivec2(0),ivec2(sz)-ivec2(1));
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,L),0).rg;
    ${masked ? 'if(idx.g==0u) discard;' : ''}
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
${import.meta.LITE ? '' : 'uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;'}
${gbDecl(gb)} const float PI=3.14159265359;
${import.meta.LITE ? '' : GLSL_DOOM_SHADE_HELPERS}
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
  ${import.meta.LITE ? '' : `vec4 hdRect = texelFetch(u_hdInfo, ivec2(u_skyLayer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(u_skyLayer * 2 + 1, 0), 0);`}
  vec3 rgb;
  ${import.meta.LITE ? '' : `if(u_useUpscaled != 0 && hdMeta.x >= 0.0) {
    vec3 hdRgb = textureLod(u_hdAtlas, vec3(hdRect.xy + vec2(uu, vv) * hdRect.zw, hdMeta.x), 0.0).rgb;
    rgb = applyDoomPaletteTint(hdRgb, u_paletteRow);
  } else `}{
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

const SPRITE_CLASSIC_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int; precision highp usampler2DArray; precision highp usampler2D; precision highp sampler2DArray;
uniform highp usampler2DArray u_atlas; uniform sampler2D u_texInfo; uniform highp usampler2D u_colormap;
uniform sampler2D u_palette; uniform int u_fixedMap; uniform int u_paletteRow; uniform float u_extralight;
${import.meta.LITE ? '' : 'uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;'}
in vec2 v_uv; flat in float v_light; in float v_depth; flat in int v_layer; ${gbDecl(gb)}
${gb ? 'flat in vec3 v_nrm; flat in int v_meta; flat in int v_type;' : ''}
${import.meta.LITE ? '' : GLSL_DOOM_SHADE_HELPERS}
void main(){
  ${import.meta.LITE ? '' : 'vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);'}
  int row;
  if(u_fixedMap>=0) row=u_fixedMap;
  else if(v_light<0.0) row=0;
  else {
    int lightnum=clamp(int(round(v_light))+int(round(u_extralight)),0,15);
    int j=int(clamp(floor(2560.0/max(v_depth,1.0)),0.0,47.0));
    row=clamp((15-lightnum)*4-(j/2),0,31);
  }
  ${import.meta.LITE ? '' : `vec4 hdRect = texelFetch(u_hdInfo, ivec2(v_layer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(v_layer * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);`}
  vec3 rgb;
  ${import.meta.LITE ? '' : `if(useHd) {
    vec2 halfTexel = vec2(0.5) / max(hdMeta.zw, vec2(1.0));
    vec2 sampleUV = hdRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    if(hdTex.a < 0.5) discard;
    rgb = applyDoomShade(hdTex.rgb, row, u_paletteRow);
  } else `}{
    vec2 size=texelFetch(u_texInfo,ivec2(v_layer,0),0).xy;
    ivec2 texel=ivec2(clamp(v_uv*size,vec2(0.0),size-vec2(1.0)));
    uvec2 idx=texelFetch(u_atlas,ivec3(texel,v_layer),0).rg;
    if(idx.g==0u) discard;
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
${import.meta.LITE ? '' : 'uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;'}
${import.meta.LITE ? '' : 'uniform int u_holidayMode;'}
in vec2 v_uv; flat in float v_light; in float v_depth; flat in int v_layer; ${gbDecl(gb)}
${gb ? 'flat in vec3 v_nrm; flat in int v_meta; flat in int v_type;' : ''}
const int FUZZ_DY[50] = int[50](${FUZZ_DY.join(', ')});
const float FUZZ_DARKEN[50] = float[50](${FUZZ_DARKEN.join(', ')});
void main(){
  ${import.meta.LITE ? '' : 'vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);'}
  ${import.meta.LITE ? '' : `vec4 hdRect = texelFetch(u_hdInfo, ivec2(v_layer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(v_layer * 2 + 1, 0), 0);
  // Holiday Spectres have taller billboards than their WAD patch, so only they cut out
  // with the upscaled alpha; every other pack keeps the original WAD silhouette.
  if(u_holidayMode != 0 && u_useUpscaled != 0 && hdMeta.x >= 0.0) {
    vec2 halfTexel = vec2(0.5) / max(hdMeta.zw, vec2(1.0));
    vec2 sampleUV = hdRect.xy + clamp(v_uv, halfTexel, vec2(1.0) - halfTexel) * hdRect.zw;
    vec4 hdTex = textureGrad(u_hdAtlas, vec3(sampleUV, hdMeta.x), duvdx * hdRect.zw, duvdy * hdRect.zw);
    if(hdTex.a < 0.5) discard;
  } else `}{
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
  ${import.meta.LITE ? '' : `if(u_holidayMode != 0) {
    float spark = float((colHash ^ (vy * 2654435761u)) & 255u) / 255.0;
    vec3 tint = spark < 0.33 ? vec3(0.32, 0.44, 0.56) : (spark > 0.66 ? vec3(0.48, 0.14, 0.16) : vec3(0.18, 0.42, 0.24));
    rgb = clamp(rgb + tint * (0.20 + 0.22 * spark), vec3(0.0), vec3(1.0));
  }`}
  fragColor=vec4(rgb,1.0);
  ${gb ? 'o_nd=vec4(v_nrm, v_depth); o_meta=uvec4(uvec2(clamp(v_uv,0.0,1.0)*65535.0), uint(v_type), uint(v_meta));' : ''}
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
${import.meta.LITE ? '' : 'uniform sampler2DArray u_hdAtlas; uniform sampler2D u_hdInfo; uniform int u_useUpscaled;'}
${import.meta.LITE ? '' : `uniform sampler2DArray u_pbrNormalAtlas; uniform sampler2DArray u_pbrOrmAtlas; uniform sampler2DArray u_pbrEmiAtlas;
uniform sampler2D u_pbrInfo; uniform int u_usePbr;
uniform float u_hudYaw; uniform float u_hudPlayerLight; uniform float u_hudExtraLight;`}
in vec2 v_uv; in vec2 v_virtPos;
flat in int v_layer; flat in int v_palRow; flat in int v_sid; flat in int v_cmapRow; flat in int v_fuzz; ${gbDecl(gb)}
${import.meta.LITE ? '' : GLSL_DOOM_SHADE_HELPERS}
${import.meta.LITE ? '' : GLSL_HUD_PBR_HELPER}
void main(){
  ${import.meta.LITE ? '' : 'vec2 duvdx = dFdx(v_uv), duvdy = dFdy(v_uv);'}
  ${import.meta.LITE ? '' : `vec4 hdRect = texelFetch(u_hdInfo, ivec2(v_layer * 2, 0), 0);
  vec4 hdMeta = texelFetch(u_hdInfo, ivec2(v_layer * 2 + 1, 0), 0);
  bool useHd = (u_useUpscaled != 0 && hdMeta.x >= 0.0);
  // PBR Render Packs shade metallic panels + weapons; fuzzed (Partial Invisibility)
  // and Invulnerability (COLORMAP row 32) weapon frames keep the vanilla paths.
  vec4 pRect = texelFetch(u_pbrInfo, ivec2(v_layer * 2, 0), 0);
  vec4 pMeta = texelFetch(u_pbrInfo, ivec2(v_layer * 2 + 1, 0), 0);
  bool shadePbr = (u_usePbr != 0 && v_fuzz == 0 && v_cmapRow != 32 && pMeta.x >= 0.0 && (int(pMeta.y + 0.5) & PBR_FLAG_HUD_SHADE) != 0);`}
  vec3 rgb;
  float alpha=1.0;
  ${import.meta.LITE ? '' : `if(shadePbr) {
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
  } else `}{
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

  const makeCachedProg = (vs: string, fs: string): CachedProg => createCachedProg(gl, vs, fs);

  const worldClassicOpaqueProg = makeCachedProg(WORLD_VS(gb, gb), WORLD_CLASSIC_FS(gb, false));
  const worldClassicMaskedProg = makeCachedProg(WORLD_VS(gb, gb), WORLD_CLASSIC_FS(gb, true));
  const skyPolyProg = makeCachedProg(SKY_POLY_VS, SKY_FS(gb));
  const skyBgProg = makeCachedProg(SKY_BG_VS, SKY_FS(gb));
  const spriteClassicProg = makeCachedProg(SPRITE_VS(gb), SPRITE_CLASSIC_FS(gb));
  const spriteFuzzProg = makeCachedProg(SPRITE_VS(gb), SPRITE_FUZZ_FS(gb));
  const hudProg = makeCachedProg(HUD_VS, HUD_FS(gb));

  const wipe = createWebGL2Wipe(gl);
  const automapCtl = createAutomap(gl, gb);
  const postprocess = opts.postProcessFactory ? opts.postProcessFactory(gl) : null;

  const sprTex = spriteTextures(wad, initSpriteDefs(wad));
  const sprIndex = new Map<string, number>();
  for (let i = 0; i < sprTex.length; i++) sprIndex.set(sprTex[i].name, i);
  const weaponSet = new Set(weaponSpriteLumps());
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
    for (const ep of import.meta.LITE ? [] : [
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
  let atlas: WebGLTexture | null = null, texInfo: WebGLTexture | null = null;
  let sectorLightTex: WebGLTexture | null = null, texTransTex: WebGLTexture | null = null;
  let worldVao: WebGLVertexArrayObject | null = null, worldVbo: WebGLBuffer | null = null;
  let skyVao: WebGLVertexArrayObject | null = null, skyVbo: WebGLBuffer | null = null;
  let vertexCount = 0, opaqueVertexCount = 0, liquidVertexCount = 0, maskedVertexCount = 0;
  let skyVertexCount = 0, layerCount = 0, sectorCount = 0, spriteLayerOffset = 0;
  let width = 0, height = 0;
  let vpX = 0, vpY = 0, vpW = 1, vpH = 1;
  let baseVpX = 0, baseVpY = 0, baseVpW = 1, baseVpH = 1;
  let hudScaleX = 1, hudScaleY = 1, fuzzTick = 0;

  let gFbo: WebGLFramebuffer | null = null;
  let gColorTex: WebGLTexture | null = null, gNdTex: WebGLTexture | null = null, gUvTex: WebGLTexture | null = null, gDepthRb: WebGLRenderbuffer | null = null;
  // Snapshot of the rendered opaque scene colour, sampled by MF_SHADOW fuzz sprites.
  let fuzzBgTex: WebGLTexture | null = null;

  const emptyVao = gl.createVertexArray()!;
  const packs = import.meta.LITE ? null : createPackRenderer({
    gl, gb, postprocess, sprTex, weaponSet, hudReqs, emptyVao,
  });
  const spriteVao = gl.createVertexArray()!;
  const spriteVbo = gl.createBuffer()!;
  let spriteVboCapBytes = 0;
  const hudVao = gl.createVertexArray()!;
  const hudVbo = gl.createBuffer()!;
  let hudVboCapBytes = 0;
  let hudScratch = new Float32Array(512 * 8);

  // Configure static VAO divisors/attribs once for HUD.
  gl.bindVertexArray(hudVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, hudVbo);
  gl.enableVertexAttribArray(0); gl.vertexAttribDivisor(0, 1); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribDivisor(1, 1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
  gl.bindVertexArray(null);

  // Configure static VAO divisors for sprites.
  gl.bindVertexArray(spriteVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, spriteVbo);
  for (let i = 0; i < 4; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribDivisor(i, 1); }
  gl.bindVertexArray(null);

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
    const maxLayers = Number(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) || 256);
    if (textures.length > maxLayers) {
      throw new Error(`Level requires ${textures.length} texture array layers, exceeding WebGL2 MAX_ARRAY_TEXTURE_LAYERS (${maxLayers}).`);
    }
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

  function bindWorldTextures(): void {
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, cmapTex);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex);
  }

  resize();

  return {
    clipZeroToOne: false,
    patchOf,
    get width() { return width; },
    get height() { return height; },
    automap: automapCtl,
    postProcess: postprocess ?? undefined,
    ...(packs && {
      upscaled: packs.upscaled,
      pbr: packs.pbr,
      setPbrLighting: packs.setPbrLighting,
      setChristmasMode: packs.setChristmasMode,
      setHolidayBanner: packs.setHolidayBanner,
      drawChristmasEffects: (...args: Parameters<typeof packs.drawChristmasEffects>) => {
        gl.viewport(vpX, height - vpY - vpH, vpW, vpH);
        packs.drawChristmasEffects(...args);
      },
    }),
    spriteLayerOf(name) { const i = sprIndex.get(name); return i === undefined ? undefined : spriteLayerOffset + i; },
    resize,
    setLevel(geo, sectors) {
      sectorCount = sectors; layerCount = geo.textures.length; spriteLayerOffset = geo.textures.length;
      vertexCount = geo.count;
      opaqueVertexCount = geo.opaqueCount;
      liquidVertexCount = geo.liquidCount;
      maskedVertexCount = geo.maskedCount;
      skyVertexCount = geo.skyCount;
      packs?.setLevel(geo);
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
      opaqueVertexCount = geo.opaqueCount;
      liquidVertexCount = geo.liquidCount;
      maskedVertexCount = geo.maskedCount;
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
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo);
      gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex);
      const setSkyUniforms = (cp: CachedProg): void => {
        gl.uniform3fv(cp.right, right);
        gl.uniform3fv(cp.forward, forward);
        gl.uniform1f(cp.tanHalfX, tanHalfX);
        gl.uniform1f(cp.tanHalfY, tanHalfY);
        gl.uniform4f(cp.vpRect, vpX, glVpY, vpW, vpH);
        gl.uniform1i(cp.skyLayer, skyLayer);
        gl.uniform1i(cp.paletteRow, paletteRow);
        packs?.bindWorldHd(cp);
      };
      if (skyVertexCount > 0) {
        gl.depthFunc(gl.LESS); gl.depthMask(true);
        gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW);
        gl.useProgram(skyPolyProg.prog);
        gl.uniformMatrix4fv(skyPolyProg.mvp, false, mvp);
        setSkyUniforms(skyPolyProg);
        gl.bindVertexArray(skyVao); gl.drawArrays(gl.TRIANGLES, 0, skyVertexCount);
        gl.disable(gl.CULL_FACE);
      }
      gl.depthFunc(gl.LEQUAL); gl.depthMask(false);
      gl.useProgram(skyBgProg.prog);
      setSkyUniforms(skyBgProg);
      gl.bindVertexArray(emptyVao); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.depthMask(true); gl.depthFunc(gl.LESS);
    },
    drawWorld(mvp, paletteRow, fixedMap, extralight, sectorLight, texTrans) {
      gl.viewport(vpX, height - vpY - vpH, vpW, vpH);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, texTransTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, layerCount, 1, gl.RED_INTEGER, gl.UNSIGNED_INT, texTrans);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, sectorLightTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sectorCount, 1, gl.RED, gl.FLOAT, sectorLight);
      bindWorldTextures();

      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.BLEND);
      gl.bindVertexArray(worldVao);

      const setCommon = (cp: CachedProg): void => {
        gl.useProgram(cp.prog);
        gl.uniformMatrix4fv(cp.mvp, false, mvp);
        gl.uniform1i(cp.fixedMap, fixedMap);
        gl.uniform1i(cp.paletteRow, paletteRow);
        gl.uniform1f(cp.extralight, extralight);
        packs?.bindWorldHd(cp);
      };

      const solidAndLiquid = opaqueVertexCount + liquidVertexCount;
      if (import.meta.LITE || !packs?.pbrEnabled) {
        if (solidAndLiquid > 0) {
          gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW);
          setCommon(worldClassicOpaqueProg);
          gl.drawArrays(gl.TRIANGLES, 0, solidAndLiquid);
        }
        if (maskedVertexCount > 0) {
          gl.disable(gl.CULL_FACE);
          setCommon(worldClassicMaskedProg);
          gl.drawArrays(gl.TRIANGLES, solidAndLiquid, maskedVertexCount);
        }
      } else {
        packs.drawWorldPbr(
          mvp,
          { opaque: opaqueVertexCount, liquid: liquidVertexCount, masked: maskedVertexCount },
          setCommon,
          worldClassicOpaqueProg,
        );
      }
      gl.disable(gl.CULL_FACE);
      void vertexCount;
      lastMvp = mvp; lastPalRow = paletteRow; lastFixed = fixedMap; lastExtra = extralight;
    },
    drawSprites(inst, opaqueCount, fuzzCount, cameraRight, fuzzTick) {
      const total = opaqueCount + fuzzCount;
      if (total <= 0) return;
      gl.viewport(vpX, height - vpY - vpH, vpW, vpH);
      gl.bindVertexArray(spriteVao); gl.bindBuffer(gl.ARRAY_BUFFER, spriteVbo);
      const byteLen = total * 24;
      if (byteLen > spriteVboCapBytes) {
        spriteVboCapBytes = Math.max(byteLen, spriteVboCapBytes * 2 || 4096);
        gl.bufferData(gl.ARRAY_BUFFER, spriteVboCapBytes, gl.DYNAMIC_DRAW);
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, inst.subarray(0, total * 6));

      if (opaqueCount > 0) {
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 24, 12);
        gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, 16);
        gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 24, 20);
        gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        const cp = packs?.pbrEnabled ? packs.spritePbrProg : spriteClassicProg;
        gl.useProgram(cp.prog);
        gl.uniformMatrix4fv(cp.mvp, false, lastMvp);
        gl.uniform3fv(cp.camRight, cameraRight);
        gl.uniform1i(cp.fixedMap, lastFixed); gl.uniform1i(cp.paletteRow, lastPalRow); gl.uniform1f(cp.extralight, lastExtra);
        bindWorldTextures();
        packs?.bindSpriteHd(cp);
        if (packs?.pbrEnabled) packs.bindSpritePbr();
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
        gl.useProgram(spriteFuzzProg.prog);
        gl.uniformMatrix4fv(spriteFuzzProg.mvp, false, lastMvp);
        gl.uniform3fv(spriteFuzzProg.camRight, cameraRight);
        gl.uniform1i(spriteFuzzProg.fuzzTick, fuzzTick | 0);
        gl.uniform1i(spriteFuzzProg.holidayMode, packs?.christmasMode ? 1 : 0);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texInfo);
        packs?.bindSpriteHd(spriteFuzzProg);
        gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, fuzzBgTex);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, fuzzCount);
        gl.depthMask(true);
      }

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

      const neededFloats = quads.length * 8;
      if (neededFloats > hudScratch.length) {
        let len = hudScratch.length;
        while (len < neededFloats) len *= 2;
        hudScratch = new Float32Array(len);
      }

      // Atlas quads are drawn in runs; the holiday banner (its own canvas texture)
      // splits a run so draw order is preserved. hudVao's divisors are static.
      const flushAtlasBatch = (batch: Quad[]): void => {
        if (batch.length === 0) return;
        let n = 0;
        const data = hudScratch;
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
        const byteLen = n * 32;
        if (byteLen > hudVboCapBytes) {
          hudVboCapBytes = Math.max(byteLen, hudVboCapBytes * 2 || 4096);
          gl.bufferData(gl.ARRAY_BUFFER, hudVboCapBytes, gl.DYNAMIC_DRAW);
        }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.subarray(0, n * 8));
        gl.useProgram(hudProg.prog);
        gl.uniform2f(hudProg.hudScale, hudScaleX, hudScaleY);
        gl.uniform1ui(hudProg.fuzzTick, fuzzTick);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, hudAtlasTex);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, hudSizesTex);
        gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, cmapTex);
        gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, palTex);
        packs?.bindHud(hudProg);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, n);
      };

      let run: Quad[] = [];
      for (const q of quads) {
        if (!import.meta.LITE && packs?.hasHolidayBanner && q.name === HOLIDAY_BANNER_PATCH_NAME) {
          flushAtlasBatch(run);
          run = [];
          const img = patchOf.get(q.name);
          packs.drawHolidayBanner(q, q.w ?? img?.width ?? 256, q.h ?? img?.height ?? 58, paletteRow, hudScaleX, hudScaleY, canBlend);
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
