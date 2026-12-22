// WebGL2 post-processing — the analogue of webgpu/postprocess.ts. The scene
// renders into a G-buffer (colour + normal/depth + integer meta); this pass
// composites any per-object/surface filters followed by an optional whole-screen
// post-process filter before the melt.
//
// The harness is GLSL ES 3.00 with a `#define texture2D texture` shim, so the
// effect modules' `glsl` bodies (Shadertoy `mainImage`, Shadertoy uniform names)
// compile almost verbatim. iChannel0 is the scene colour; iChannelND is the DOOM
// G-buffer (normal.xyz + linear depth.w), read via iNormal0()/iDepth0().

import { createProgram } from './glutil.js';
import { EFFECTS } from '../effects/index.js';
import type { PostEffect } from '../effects/index.js';
import { PP_TEX_SIZE, PP_TEX_COUNT, generatePPTextures } from '../pptextures.js';
import { parseChannels, loadChannel, CHANNEL_TYPES, type ChannelSpec, type LoadedChannel } from '../ppchannels.js';
import type { PostEffectInfo, PostProcessControl, ShaderError } from '../renderer.js';
import {
  NONE_EFFECT, CUSTOM_EFFECT, CATEGORY_MASK_ALL,
  createDefaultFilterConfig, cloneFilterConfig, sanitizeFilterConfig,
  applySingleEffect, setScreenFilter, setObjectFilter, applyAllObjectsFilter,
  primaryEffectName, isScreenEffect,
  type FilterConfig, type ObjectCategoryId, type CustomShaderTarget,
} from '../filter-config.js';
import {
  WATER_PBR_DEFAULT, WATER_PBR_INTERNAL_EFFECT, WATER_PBR_EFFECT, planCombinedPasses,
  type PlannedCombinedPass,
} from '../water-pbr.js';

const VS = `#version 300 es
void main(){ vec2 p=vec2(gl_VertexID==1?3.0:-1.0, gl_VertexID==2?3.0:-1.0); gl_Position=vec4(p,0.0,1.0); }`;

const FS_HEADER = `#version 300 es
precision highp float;
precision highp sampler2DArray;
precision highp sampler3D;
precision highp usampler2D;
#define texture2D texture
uniform vec3 iResolution;
uniform float iTime;
uniform float iFrame;
uniform uint iWaterPbr;
uniform vec4 iMouse;
uniform sampler2D iChannel0;    // scene colour
uniform sampler2D iChannelND;   // normal.xyz + linear depth.w
uniform highp usampler2D iChannelMeta;   // integer meta: uv*65535, type-or-surface, category|flip<<3|rot<<4
uniform vec3 iCamPos;
uniform vec3 iCamRight;
uniform vec3 iCamUp;
uniform vec3 iCamFwd;
uniform float iTanHalfFovX;
uniform float iTanHalfFovY;
uniform float iViewOffsetY;
uniform float iViewScaleY;
uniform uint iCategoryMask;
uniform uint iFilterFlags;
uniform highp sampler2DArray iChannels;   // built-in noise/pattern library (repeat + mipmap)
out vec4 _outColor;
const int iNoiseRGBA = 0;   // uncorrelated per-texel rgba white noise
const int iNoiseValue = 1;  // smooth grey value noise
const int iBlueNoise = 2;   // approximate blue noise (dither)
const int iCrosshatch = 3;  // cross-hatch tonal-art-map (ink where luma < texel)
vec4 iChan(int layer, vec2 uv){ return texture(iChannels, vec3(uv, float(layer))); }
vec4 iColor0(vec2 uv){ return texture(iChannel0, uv); }        // == texture2D(iChannel0, uv)
vec3 iNormal0(vec2 uv){ return texture(iChannelND, uv).xyz; }
float iDepth0(vec2 uv){ return texture(iChannelND, uv).w; }    // map units
// Per-surface texture UV of the pixel at uv. Sprites/HUD read 0..1 across the
// patch; world walls/floors read 0..1 within a tile (wrapped). Sky reads its
// panorama u/v. Handy for aligning effects to a surface instead of the screen.
// Integer meta target, point-sampled (texelFetch) so ids never blend at edges.
uvec4 iMeta(vec2 uv){
  ivec2 maxPx = max(ivec2(iResolution.xy) - ivec2(1), ivec2(0));
  return texelFetch(iChannelMeta, clamp(ivec2(uv * iResolution.xy), ivec2(0), maxPx), 0);
}
vec2 iUV0(vec2 uv){ uvec4 m = iMeta(uv); return vec2(m.xy) / 65535.0; }
// category 1..7: 1 world, 2 enemy, 3 powerup, 4 effect, 5 HUD, 6 HUD num, 7 weapon (0 = sky).
float iSpriteCategory(vec2 uv){ return float(iMeta(uv).w & 7u); }
float iSpriteType(vec2 uv){ uvec4 m = iMeta(uv); return (m.w & 7u) == 1u ? 0.0 : float(m.z); }  // MT_* (0 = world/HUD/sky)
float iSpriteFlip(vec2 uv){ return float((iMeta(uv).w >> 3u) & 1u); }
float iSpriteRotation(vec2 uv){ return float((iMeta(uv).w >> 4u) & 7u); }
// ---- world surfaces (see src/surfaceid.ts) --------------------------------
const float kSurfFloor      = 1.0;
const float kSurfCeiling    = 2.0;
const float kSurfWallUpper  = 3.0;  // above a lower back ceiling — door faces
const float kSurfWallMiddle = 4.0;  // two-sided middle: grates, fences
const float kSurfWallLower  = 5.0;  // below a higher back floor — lift/step fronts
const float kSurfWallSolid  = 6.0;  // one-sided wall, floor to ceiling
float iSurfaceKind(vec2 uv){ uvec4 m = iMeta(uv); return (m.w & 7u) != 1u ? 0.0 : float(m.z & 7u); }
bool iSurfaceIsLiquid(vec2 uv){ uvec4 m = iMeta(uv); return (m.w & 7u) == 1u && (m.z & 8u) != 0u; }
bool iWaterPbrEnabled(){ return iWaterPbr != 0u; }
const float kSpcDoor     = 1.0;
const float kSpcSwitch   = 2.0;    // wall wearing an SW1/SW2 switch graphic
const float kSpcLift     = 4.0;
const float kSpcDamage   = 8.0;    // nukage / slime / hellslime — FLOORS only
const float kSpcSecret   = 16.0;   // FLOORS only
const float kSpcTeleport = 32.0;
const float kSpcExit     = 64.0;
const float kSpcMover    = 128.0;  // any other moving floor/ceiling: stairs, crushers
float iSurfaceFlags(vec2 uv){ uvec4 m = iMeta(uv); return (m.w & 7u) != 1u ? 0.0 : float((m.z >> 8u) & 255u); }
bool iSurfaceHas(vec2 uv, float flag){ return (uint(iSurfaceFlags(uv)) & uint(flag)) != 0u; }
float iDepth01(vec2 uv){ return clamp(iDepth0(uv) / 20000.0, 0.0, 1.0); }   // 0 = eye, 1 = far clip
// World-space position of the surface at uv, reconstructed from linear depth +
// the camera basis (Y up). Meaningless on sky (no geometry) or UI (depth ~0).
vec3 iWorldPos(vec2 uv){
  float d = iDepth0(uv);
  float vpY = ((1.0 - uv.y) - iViewOffsetY) / max(iViewScaleY, 1e-5);
  vec2 ndc = vec2(uv.x * 2.0 - 1.0, 1.0 - vpY * 2.0);
  return iCamPos + d * (iCamFwd + iCamRight * (ndc.x * iTanHalfFovX) + iCamUp * (ndc.y * iTanHalfFovY));
}
`;

const FS_FOOTER = `
uint _pixelCategory(ivec2 px) {
  ivec2 maxPx = max(ivec2(iResolution.xy) - ivec2(1), ivec2(0));
  uvec4 m = texelFetch(iChannelMeta, clamp(px, ivec2(0), maxPx), 0);
  uint cat = m.w & 7u;
  if (cat == 0u) return 3u;
  if (cat == 1u) {
    uint kind = m.z & 7u;
    if (kind == 1u && (m.z & 8u) != 0u) return 2u;
    if (kind <= 2u) return 1u;
    return 0u;
  }
  if (cat == 2u) return 4u;
  if (cat == 3u) return 5u;
  if (cat == 4u) return 6u;
  if (cat == 7u) return 7u;
  return 8u;
}
void main(){
  vec4 c = vec4(0.0);
  mainImage(c, gl_FragCoord.xy);
  if (iCategoryMask != 0xffffffffu) {
    uint bit = 1u << _pixelCategory(ivec2(gl_FragCoord.xy));
    if ((iCategoryMask & bit) == 0u) discard;
  }
  _outColor = c;
}
`;

// Lines the fragment harness prepends, to map compile-log line numbers to the editor.
const FS_HEADER_LINES = FS_HEADER.split('\n').length - 1;

interface Locs {
  iResolution: WebGLUniformLocation | null;
  iTime: WebGLUniformLocation | null;
  iFrame: WebGLUniformLocation | null;
  iWaterPbr: WebGLUniformLocation | null;
  iMouse: WebGLUniformLocation | null;
  iChannel0: WebGLUniformLocation | null;
  iChannelND: WebGLUniformLocation | null;
  iChannelMeta: WebGLUniformLocation | null;
  iChannels: WebGLUniformLocation | null;
  iCamPos: WebGLUniformLocation | null;
  iCamRight: WebGLUniformLocation | null;
  iCamUp: WebGLUniformLocation | null;
  iCamFwd: WebGLUniformLocation | null;
  iTanHalfFovX: WebGLUniformLocation | null;
  iTanHalfFovY: WebGLUniformLocation | null;
  iViewOffsetY: WebGLUniformLocation | null;
  iViewScaleY: WebGLUniformLocation | null;
  iCategoryMask: WebGLUniformLocation | null;
  iFilterFlags: WebGLUniformLocation | null;
}

export interface WebGL2PostProcess extends PostProcessControl {
  setInputs(colorTex: WebGLTexture, ndTex: WebGLTexture, uvTex: WebGLTexture): void;
  render(targetFbo: WebGLFramebuffer | null, width: number, height: number, dtMs: number): void;
}

export type WebGL2PostProcessFactory = (gl: WebGL2RenderingContext) => WebGL2PostProcess;

export function createWebGL2PostProcess(gl: WebGL2RenderingContext): WebGL2PostProcess {
  const usable = EFFECTS.filter((e): e is PostEffect & { glsl: string } => typeof e.glsl === 'string');
  const emptyVao = gl.createVertexArray()!;

  // Built-in texture library: a mip-mapped, repeat-wrapped 2D array of procedural
  // noise/pattern layers, uploaded once and bound to texture unit 2 (iChannels).
  const libTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, libTex);
  const libData = new Uint8Array(PP_TEX_SIZE * PP_TEX_SIZE * 4 * PP_TEX_COUNT);
  generatePPTextures().forEach((layer, i) => libData.set(layer, i * PP_TEX_SIZE * PP_TEX_SIZE * 4));
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, PP_TEX_SIZE, PP_TEX_SIZE, PP_TEX_COUNT, 0, gl.RGBA, gl.UNSIGNED_BYTE, libData);
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);

  // 1x1 black placeholders per target, bound while a channel is still loading.
  const CUBE_FACES = [
    gl.TEXTURE_CUBE_MAP_POSITIVE_X, gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
    gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y,
    gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_NEGATIVE_Z,
  ];
  const placeholder: Record<string, WebGLTexture> = {};
  for (const kind of ['2d', 'array', 'cube', '3d'] as const) {
    const target = gl[CHANNEL_TYPES[kind].glTarget];
    const t = gl.createTexture()!;
    gl.bindTexture(target, t);
    const black = new Uint8Array([0, 0, 0, 255]);
    if (kind === '2d') gl.texImage2D(target, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, black);
    else if (kind === 'cube') for (const f of CUBE_FACES) gl.texImage2D(f, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, black);
    else gl.texImage3D(target, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, black);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    placeholder[kind] = t;
  }

  const concat = (imgs: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(imgs.reduce((n, a) => n + a.length, 0));
    let o = 0; for (const a of imgs) { out.set(a, o); o += a.length; }
    return out;
  };
  const uploadGL = (l: LoadedChannel): WebGLTexture => {
    const kind = l.spec.kind, target = gl[CHANNEL_TYPES[kind].glTarget];
    const tex = gl.createTexture()!;
    gl.bindTexture(target, tex);
    const { width: w, height: h, images } = l;
    if (kind === '2d' && l.spec.explicitMips) {
      images.forEach((px, lvl) => gl.texImage2D(target, lvl, gl.RGBA8, Math.max(1, w >> lvl), Math.max(1, h >> lvl), 0, gl.RGBA, gl.UNSIGNED_BYTE, px));
      gl.texParameteri(target, gl.TEXTURE_MAX_LEVEL, images.length - 1);
    } else if (kind === '2d') {
      gl.texImage2D(target, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, images[0]);
      gl.generateMipmap(target);
    } else if (kind === 'cube') {
      images.forEach((px, f) => gl.texImage2D(CUBE_FACES[f], 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px));
      gl.generateMipmap(target);
    } else { // array | 3d
      gl.texImage3D(target, 0, gl.RGBA8, w, h, images.length, 0, gl.RGBA, gl.UNSIGNED_BYTE, concat(images));
      gl.generateMipmap(target);
    }
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const wrap = kind === 'cube' ? gl.CLAMP_TO_EDGE : gl.REPEAT;
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, wrap);
    return tex;
  };

  interface ChannelBind { spec: ChannelSpec; loc: WebGLUniformLocation | null; tex: WebGLTexture | null; error?: string; load: Promise<void>; }
  interface Prog { prog: WebGLProgram; loc: Locs; channels: ChannelBind[]; headerLines: number; parseErrs: { line: number; message: string }[]; }

  const compile = (glsl: string): Prog => {
    const { specs, errors: parseErrs } = parseChannels(glsl);
    const decls = specs.map((s) => `uniform ${CHANNEL_TYPES[s.kind].glsl} iChannel${s.index};`).join('\n');
    const headerLines = FS_HEADER_LINES + (decls ? decls.split('\n').length : 0);
    let prog: WebGLProgram;
    try { prog = createProgram(gl, VS, FS_HEADER + (decls ? decls + '\n' : '') + glsl + FS_FOOTER); }
    catch (e) { (e as Error & { headerLines?: number }).headerLines = headerLines; throw e; }
    const loc: Locs = {
      iResolution: gl.getUniformLocation(prog, 'iResolution'),
      iTime: gl.getUniformLocation(prog, 'iTime'),
      iFrame: gl.getUniformLocation(prog, 'iFrame'),
      iWaterPbr: gl.getUniformLocation(prog, 'iWaterPbr'),
      iMouse: gl.getUniformLocation(prog, 'iMouse'),
      iChannel0: gl.getUniformLocation(prog, 'iChannel0'),
      iChannelND: gl.getUniformLocation(prog, 'iChannelND'),
      iChannelMeta: gl.getUniformLocation(prog, 'iChannelMeta'),
      iChannels: gl.getUniformLocation(prog, 'iChannels'),
      iCamPos: gl.getUniformLocation(prog, 'iCamPos'),
      iCamRight: gl.getUniformLocation(prog, 'iCamRight'),
      iCamUp: gl.getUniformLocation(prog, 'iCamUp'),
      iCamFwd: gl.getUniformLocation(prog, 'iCamFwd'),
      iTanHalfFovX: gl.getUniformLocation(prog, 'iTanHalfFovX'),
      iTanHalfFovY: gl.getUniformLocation(prog, 'iTanHalfFovY'),
      iViewOffsetY: gl.getUniformLocation(prog, 'iViewOffsetY'),
      iViewScaleY: gl.getUniformLocation(prog, 'iViewScaleY'),
      iCategoryMask: gl.getUniformLocation(prog, 'iCategoryMask'),
      iFilterFlags: gl.getUniformLocation(prog, 'iFilterFlags'),
    };
    const channels: ChannelBind[] = specs.map((s) => {
      const cb: ChannelBind = { spec: s, loc: gl.getUniformLocation(prog, `iChannel${s.index}`), tex: null, load: Promise.resolve() };
      cb.load = loadChannel(s).then((l) => { cb.tex = uploadGL(l); }).catch((e: Error) => { cb.error = e.message; console.warn(e.message); });
      return cb;
    });
    return { prog, loc, channels, headerLines, parseErrs };
  };

  const progs = new Map<string, Prog>();
  let customProg: Prog | null = null;
  const get = (name: string): Prog => {
    if (name === CUSTOM_EFFECT && customProg) return customProg;
    let p = progs.get(name);
    if (!p) {
      if (name === WATER_PBR_INTERNAL_EFFECT) {
        try {
          p = compile(WATER_PBR_EFFECT.glsl);
        } catch (err) {
          console.warn('water-pbr shader failed to compile — falling back to passthrough:', err);
          p = progs.get(usable[0].name) ?? compile(usable[0].glsl);
        }
        progs.set(name, p);
        return p;
      }
      const eff = usable.find((e) => e.name === name) ?? usable[0];
      try {
        p = compile(eff.glsl);
      } catch (err) {
        console.warn(`post-process "${eff.name}" failed to compile — falling back to passthrough:`, err);
        p = progs.get(usable[0].name) ?? compile(usable[0].glsl);
      }
      progs.set(name, p);
    }
    return p;
  };
  get(NONE_EFFECT);

  const info: PostEffectInfo[] = usable.map((e) => ({
    name: e.name,
    scope: e.scope,
    defaultOnOverlay: e.defaultOnOverlay,
    author: e.author,
    authorUrl: e.authorUrl,
    src: e.src,
    license: e.license,
    licenseUrl: e.licenseUrl,
    hidden: e.hidden,
  }));

  let colorTex: WebGLTexture | null = null;
  let ndTex: WebGLTexture | null = null;
  let uvTex: WebGLTexture | null = null;
  let scratchTex: WebGLTexture | null = null;
  let scratchFbo: WebGLFramebuffer | null = null;
  let scratchW = 0, scratchH = 0;

  let filterConfig: FilterConfig = createDefaultFilterConfig();
  let focusedEffect = NONE_EFFECT;
  let focusedTarget: 'screen' | 'surface' = 'surface';
  let customTarget: CustomShaderTarget | null = null;
  let waterPbrEnabled = WATER_PBR_DEFAULT;
  let liquidVisible = true;
  let cachedPasses: PlannedCombinedPass[] | null = null;
  const waterPbrListeners = new Set<(enabled: boolean) => void>();

  let time = 0, frame = 0;
  const mouse = new Float32Array([0, 0, 0, 0]);
  // camPos(3), right(3), up(3), fwd(3), tanX, tanY, viewOffsetY, viewScaleY
  const cam = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, -1, 1, 1, 0, 1]);

  const ensureScratch = (width: number, height: number): void => {
    if (scratchTex && scratchFbo && scratchW === width && scratchH === height) return;
    if (scratchTex) gl.deleteTexture(scratchTex);
    if (scratchFbo) gl.deleteFramebuffer(scratchFbo);
    scratchTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, scratchTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    scratchFbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratchFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, scratchTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    scratchW = width;
    scratchH = height;
  };

  const warmPasses = (): void => {
    cachedPasses = null;
    for (const pass of planCombinedPasses(filterConfig, customTarget, waterPbrEnabled)) {
      get(pass.effect);
    }
  };
  const getPlannedPasses = (): PlannedCombinedPass[] => {
    if (!cachedPasses) {
      cachedPasses = planCombinedPasses(filterConfig, customTarget, waterPbrEnabled && liquidVisible);
    }
    return cachedPasses;
  };

  return {
    effects: info,
    language: 'glsl',
    current: () => (customTarget ? CUSTOM_EFFECT : primaryEffectName(filterConfig, focusedEffect)),
    setEffect(name: string): void {
      const effInfo = info.find((e) => e.name === name);
      if (!effInfo) return;
      customTarget = null;
      filterConfig = applySingleEffect(name, info);
      focusedEffect = name;
      focusedTarget = isScreenEffect(effInfo) ? 'screen' : 'surface';
      warmPasses();
    },
    getFilterConfig: () => cloneFilterConfig(filterConfig),
    setFilterConfig(cfg: FilterConfig): void {
      customTarget = null;
      filterConfig = sanitizeFilterConfig(cfg, info);
      focusedEffect = primaryEffectName(filterConfig, focusedEffect);
      focusedTarget = filterConfig.screen === focusedEffect && focusedEffect !== NONE_EFFECT ? 'screen' : 'surface';
      warmPasses();
    },
    setScreenEffect(name: string): void {
      customTarget = null;
      filterConfig = setScreenFilter(filterConfig, name, info);
      focusedTarget = 'screen';
      focusedEffect = name === NONE_EFFECT ? primaryEffectName(filterConfig) : filterConfig.screen;
      warmPasses();
    },
    setObjectEffect(category: ObjectCategoryId, name: string): void {
      customTarget = null;
      filterConfig = setObjectFilter(filterConfig, category, name, info);
      focusedTarget = 'surface';
      focusedEffect = name === NONE_EFFECT ? primaryEffectName(filterConfig) : filterConfig.objects[category];
      warmPasses();
    },
    setAllObjectEffects(name: string): void {
      customTarget = null;
      filterConfig = applyAllObjectsFilter(filterConfig, name, info);
      focusedTarget = 'surface';
      focusedEffect = name === NONE_EFFECT ? primaryEffectName(filterConfig) : name;
      warmPasses();
    },
    resetFilters(): void {
      customTarget = null;
      filterConfig = createDefaultFilterConfig();
      focusedEffect = NONE_EFFECT;
      focusedTarget = 'surface';
      warmPasses();
    },
    isWaterPbrEnabled: () => waterPbrEnabled,
    setWaterPbrEnabled(enabled: boolean): void {
      const next = Boolean(enabled);
      const changed = next !== waterPbrEnabled;
      waterPbrEnabled = next;
      warmPasses();
      if (changed) {
        for (const fn of waterPbrListeners) fn(waterPbrEnabled);
      }
    },
    onWaterPbrChange(listener: (enabled: boolean) => void): () => void {
      waterPbrListeners.add(listener);
      return () => { waterPbrListeners.delete(listener); };
    },
    setLiquidVisible(visible: boolean): void {
      const next = Boolean(visible);
      if (next !== liquidVisible) {
        liquidVisible = next;
        cachedPasses = null;
      }
    },
    setMouse(x, y, down): void { mouse[0] = x; mouse[1] = y; mouse[2] = down ? 1 : 0; },
    setCamera(pos, right, up, fwd, tanX, tanY, viewOffsetY = 0, viewScaleY = 1): void {
      cam[0] = pos[0]; cam[1] = pos[1]; cam[2] = pos[2];
      cam[3] = right[0]; cam[4] = right[1]; cam[5] = right[2];
      cam[6] = up[0]; cam[7] = up[1]; cam[8] = up[2];
      cam[9] = fwd[0]; cam[10] = fwd[1]; cam[11] = fwd[2];
      cam[12] = tanX; cam[13] = tanY;
      cam[14] = viewOffsetY; cam[15] = viewScaleY;
    },
    sourceOf: (name) => (usable.find((e) => e.name === name)?.glsl ?? usable[0].glsl).trim(),
    async setCustomSource(source: string): Promise<ShaderError[]> {
      let p: Prog;
      try {
        p = compile(source);
      } catch (e) {
        const err = e as Error & { headerLines?: number };
        const hl = err.headerLines ?? FS_HEADER_LINES;
        const log = err.message ?? String(e);
        const errs: ShaderError[] = [];
        const re = /ERROR:\s*\d+:(\d+):\s*(.*)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(log))) {
          errs.push({ line: Math.max(1, Number(m[1]) - hl), col: 1, message: m[2].trim() });
        }
        return errs.length ? errs : [{ line: 1, col: 1, message: log }];
      }
      customProg = p;
      if (!customTarget) {
        if (focusedTarget === 'screen' && filterConfig.screen !== NONE_EFFECT) {
          customTarget = { kind: 'screen' };
        } else if (
          focusedTarget === 'surface' &&
          focusedEffect !== NONE_EFFECT &&
          focusedEffect !== CUSTOM_EFFECT &&
          Object.values(filterConfig.objects).includes(focusedEffect)
        ) {
          customTarget = { kind: 'surface', replaceEffect: focusedEffect };
        } else {
          customTarget = { kind: 'all' };
        }
      }
      warmPasses();
      await Promise.all(p.channels.map((c) => c.load));
      return [
        ...p.parseErrs.map((e) => ({ line: e.line, col: 1, message: e.message, kind: 'resource' as const })),
        ...p.channels.filter((c) => c.error).map((c) => ({ line: c.spec.line, col: 1, message: c.error!, kind: 'resource' as const })),
      ];
    },
    setInputs(c, nd, uv): void { colorTex = c; ndTex = nd; uvTex = uv; },
    render(targetFbo, width, height, dtMs): void {
      time += dtMs / 1000;
      frame += 1;

      const passes = getPlannedPasses();
      if (passes.some((p) => p.target === 'scratch' || p.source === 'scratch')) {
        ensureScratch(width, height);
      }

      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
      gl.bindVertexArray(emptyVao);

      let boundFbo: WebGLFramebuffer | null | undefined = undefined;
      for (const pass of passes) {
        const destFbo = pass.target === 'scratch' ? scratchFbo : targetFbo;
        if (destFbo !== boundFbo) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, destFbo);
          boundFbo = destFbo;
        }
        if (pass.loadOp === 'clear' && pass.categoryMask !== CATEGORY_MASK_ALL) {
          gl.clearColor(0, 0, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }

        const p = get(pass.effect);
        gl.useProgram(p.prog);
        gl.uniform3f(p.loc.iResolution, width, height, 1);
        gl.uniform1f(p.loc.iTime, time);
        gl.uniform1f(p.loc.iFrame, frame);
        if (p.loc.iWaterPbr !== null) gl.uniform1ui(p.loc.iWaterPbr, pass.waterPbrUniform);
        gl.uniform4f(p.loc.iMouse, mouse[0], mouse[1], mouse[2], 0);
        gl.uniform3f(p.loc.iCamPos, cam[0], cam[1], cam[2]);
        gl.uniform3f(p.loc.iCamRight, cam[3], cam[4], cam[5]);
        gl.uniform3f(p.loc.iCamUp, cam[6], cam[7], cam[8]);
        gl.uniform3f(p.loc.iCamFwd, cam[9], cam[10], cam[11]);
        gl.uniform1f(p.loc.iTanHalfFovX, cam[12]);
        gl.uniform1f(p.loc.iTanHalfFovY, cam[13]);
        if (p.loc.iViewOffsetY !== null) gl.uniform1f(p.loc.iViewOffsetY, cam[14]);
        if (p.loc.iViewScaleY !== null) gl.uniform1f(p.loc.iViewScaleY, cam[15]);
        if (p.loc.iCategoryMask !== null) gl.uniform1ui(p.loc.iCategoryMask, pass.categoryMask >>> 0);
        if (p.loc.iFilterFlags !== null) gl.uniform1ui(p.loc.iFilterFlags, pass.flags >>> 0);

        const srcColor = pass.source === 'scratch' ? scratchTex : colorTex;
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcColor); gl.uniform1i(p.loc.iChannel0, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, ndTex); gl.uniform1i(p.loc.iChannelND, 1);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D_ARRAY, libTex); gl.uniform1i(p.loc.iChannels, 2);
        gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, uvTex); gl.uniform1i(p.loc.iChannelMeta, 3);
        p.channels.forEach((c, idx) => {
          const unit = 4 + idx, target = gl[CHANNEL_TYPES[c.spec.kind].glTarget];
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(target, c.tex ?? placeholder[c.spec.kind]);
          gl.uniform1i(c.loc, unit);
        });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      gl.bindVertexArray(null);
    },
  };
}
