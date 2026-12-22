// Pure, backend-agnostic state, persistence, render-pass planning, and shared
// procedural realtime PBR liquid shader code for water/liquid surfaces.
//
// Zero DOM or GPU dependencies so both WebGPU and WebGL2 backends share one
// source of truth and unit tests can run directly under Node.

import {
  NONE_EFFECT, CATEGORY_MASK_ALL, planFilterPasses,
  type FilterConfig, type CustomShaderTarget, type PlannedFilterPass,
} from './filter-config.js';
import {
  WATER_PBR_STORAGE_KEY,
  getDefaultPreferenceStorage,
  readPreferenceItem,
  writePreferenceJson,
  type PreferenceReader,
  type PreferenceStorage,
} from './preferences.js';

export { WATER_PBR_STORAGE_KEY };

export const WATER_PBR_DEFAULT = false;
export const WATER_PBR_QUERY_PARAM = 'waterPbr';
export const WATER_PBR_INTERNAL_EFFECT = '__water_pbr__';

/** Parse a boolean query flag against a strict allow-list. */
export function parseWaterPbrFlag(value: string | null | undefined): boolean | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'on') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'off') return false;
  return null;
}

export function hasWaterPbrUrlParam(search: string): boolean {
  return new URLSearchParams(search).has(WATER_PBR_QUERY_PARAM);
}

export function parseWaterPbrFromSearch(search: string): boolean | null {
  const q = new URLSearchParams(search);
  return parseWaterPbrFlag(q.get(WATER_PBR_QUERY_PARAM));
}

/** Update a URLSearchParams instance in place for `waterPbr` while preserving all other params. */
export function writeWaterPbrToParams(params: URLSearchParams, enabled: boolean): URLSearchParams {
  if (enabled) {
    params.set(WATER_PBR_QUERY_PARAM, '1');
  } else {
    params.delete(WATER_PBR_QUERY_PARAM);
  }
  return params;
}

export function serializeWaterPbrToJson(enabled: boolean): string {
  return JSON.stringify({
    v: 1,
    enabled: Boolean(enabled),
  });
}

export function parseWaterPbrFromJson(raw: string | null | undefined): boolean | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const enabled = (parsed as { enabled?: unknown }).enabled;
    return typeof enabled === 'boolean' ? enabled : null;
  } catch {
    return null;
  }
}

/** Resolve initial Water/Liquid PBR state: URL param > saved JSON > default (false). */
export function resolveInitialWaterPbr(
  search: string,
  savedJson: string | null | undefined,
): boolean {
  const fromUrl = parseWaterPbrFromSearch(search);
  if (fromUrl !== null) return fromUrl;
  const fromSaved = parseWaterPbrFromJson(savedJson);
  if (fromSaved !== null) return fromSaved;
  return WATER_PBR_DEFAULT;
}

// ---- localStorage persistence (WATER_PBR_STORAGE_KEY) ---------------------

/** The saved Water/Liquid PBR state the user last saw (true/false), or null
 *  when nothing valid is stored (-> follow the Render Pack's default). */
export function loadWaterPbrPreference(
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): boolean | null {
  return parseWaterPbrFromJson(readPreferenceItem(WATER_PBR_STORAGE_KEY, storage));
}

/** Persist the effective Water/Liquid PBR state explicitly (OFF is stored as
 *  `false`, not removed, so a manual OFF inside a PBR Render Pack survives a
 *  refresh). Never throws; returns false when storage is unavailable. */
export function saveWaterPbrPreference(
  enabled: boolean,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  return writePreferenceJson(WATER_PBR_STORAGE_KEY, { v: 1, enabled: Boolean(enabled) }, storage);
}

/** Water/Liquid PBR state to restore alongside a saved/URL Render Pack:
 *  explicit ?waterPbr= beats the saved state; null means "use the pack's default". */
export function resolveWaterPbrOverride(
  search: string,
  savedEnabled: boolean | null,
): boolean | null {
  const fromUrl = parseWaterPbrFromSearch(search);
  if (fromUrl !== null) return fromUrl;
  return savedEnabled;
}

/** Startup Water/Liquid PBR state for the post-process toolbar: explicit
 *  ?waterPbr= > saved preference > default (OFF). Pure; nothing is written back. */
export function resolveInitialWaterPbrPreference(
  search: string,
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): boolean {
  return resolveWaterPbrOverride(search, loadWaterPbrPreference(storage)) ?? WATER_PBR_DEFAULT;
}

/** Resolve next Water/Liquid PBR state on a Render Pack transition:
 *  - Entering a PBR pack turns liquid PBR ON automatically.
 *  - Leaving a PBR pack for a classic pack turns liquid PBR back OFF.
 *  - Switching between two non-PBR packs preserves any explicit manual toggle. */
export function resolveWaterPbrForPackTransition(
  prevPackLiquidPbr: boolean,
  nextPackLiquidPbr: boolean,
  currentWaterPbr: boolean,
): boolean {
  if (nextPackLiquidPbr) return true;
  if (prevPackLiquidPbr && !nextPackLiquidPbr) return false;
  return currentWaterPbr;
}

export interface PlannedPostPass {
  effect: string;
  source: 'scene' | 'scratch';
  target: 'scratch' | 'output';
  waterPbrUniform: 0 | 1;
}

/** Plan post-process passes so Water/Liquid Realtime PBR works standalone
 *  (when activeEffect is 'none'), inside 'materials' without double-shading,
 *  or composed ahead of any other screen/surface post-process filter. */
export function planWaterPbrPasses(
  activeEffect: string,
  waterPbrEnabled: boolean,
  customBaseEffect: string | null = null,
): PlannedPostPass[] {
  if (!waterPbrEnabled) {
    return [{
      effect: activeEffect,
      source: 'scene',
      target: 'output',
      waterPbrUniform: 0,
    }];
  }

  if (activeEffect === 'none') {
    return [{
      effect: WATER_PBR_INTERNAL_EFFECT,
      source: 'scene',
      target: 'output',
      waterPbrUniform: 1,
    }];
  }

  if (activeEffect === 'materials' || (activeEffect === 'custom' && customBaseEffect === 'materials')) {
    return [{
      effect: activeEffect,
      source: 'scene',
      target: 'output',
      waterPbrUniform: 1,
    }];
  }

  return [
    {
      effect: WATER_PBR_INTERNAL_EFFECT,
      source: 'scene',
      target: 'scratch',
      waterPbrUniform: 1,
    },
    {
      effect: activeEffect,
      source: 'scratch',
      target: 'output',
      waterPbrUniform: 1,
    },
  ];
}

export interface PlannedCombinedPass extends PlannedFilterPass {
  waterPbrUniform: 0 | 1;
}

/** Combine per-object filter planning (#3) with optional standalone Water PBR (#13). */
export function planCombinedPasses(
  cfg: FilterConfig,
  customTarget: CustomShaderTarget | null,
  waterPbrEnabled: boolean,
): PlannedCombinedPass[] {
  const waterU: 0 | 1 = waterPbrEnabled ? 1 : 0;
  if (!waterPbrEnabled || customTarget?.kind === 'all' || cfg.objects.liquids !== NONE_EFFECT) {
    return planFilterPasses(cfg, customTarget).map((p) => ({ ...p, waterPbrUniform: waterU }));
  }

  const allObjectsNone = Object.values(cfg.objects).every((v) => v === NONE_EFFECT);
  if (allObjectsNone) {
    const base = planFilterPasses(cfg, customTarget);
    if (base.length === 1 && base[0].effect === NONE_EFFECT) {
      return [{
        effect: WATER_PBR_INTERNAL_EFFECT,
        source: 'scene',
        target: 'output',
        loadOp: 'clear',
        categoryMask: CATEGORY_MASK_ALL,
        flags: 0,
        waterPbrUniform: 1,
      }];
    }
    return [
      {
        effect: WATER_PBR_INTERNAL_EFFECT,
        source: 'scene',
        target: 'scratch',
        loadOp: 'clear',
        categoryMask: CATEGORY_MASK_ALL,
        flags: 0,
        waterPbrUniform: 1,
      },
      { ...base[0], source: 'scratch', target: 'output', waterPbrUniform: 1 },
    ];
  }

  const effectiveCfg: FilterConfig = {
    ...cfg,
    objects: { ...cfg.objects, liquids: WATER_PBR_INTERNAL_EFFECT },
  };
  return planFilterPasses(effectiveCfg, customTarget).map((p) => ({ ...p, waterPbrUniform: 1 }));
}

// ---- Shared procedural realtime PBR liquid shader blocks -------------------
// Extracted so both the standalone Water PBR overlay pass and the `materials`
// effect render identical world-space ripples, refracted parallax, Beer-Lambert
// subsurface scattering, and Fresnel cubemap reflections with zero duplication.

export const LIQUID_PBR_COMMON_WGSL = /* wgsl */ `
// iChannel1:
//   faces:
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-px.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-nx.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-py.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-ny.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-pz.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-nz.png

const SUN = vec3f(0.458, 0.814, 0.356);        // pre-normalized key light, world space
const ABSORB = vec3f(3.4, 0.95, 4.2);          // Beer-Lambert sigma: green survives
const BODY = vec3f(0.020, 0.055, 0.016);       // deep colour where nothing scatters back
const SCATTER = vec3f(0.42, 0.95, 0.24);       // what comes back out — yellow-green, not neon

fn env(dir: vec3f) -> vec3f { return textureSampleLevel(iChannel1, iChannelSampler, dir, 0.0).rgb; }

// The built-in value noise decorrelates within ~12 of its 1024 texels, so one
// tile of it holds ~85 independent blobs. Callers therefore give a SCALE in map
// units — the distance over which the field should decorrelate — and this
// converts. Passing a raw frequency instead is how the first version of this
// shader ended up asking for 0.5-unit features: sub-pixel white noise, which
// differentiated into per-pixel normals and sprayed the pool with sparkle.
//
// vel is a world-space drift in map units per second, so a layer's speed does
// not silently change when its scale is retuned.
//
// The lod is explicit for two reasons: implicit derivatives are illegal in the
// non-uniform control flow of the slime branch, and bias lets the deeper layers
// be blurred further, which is what scattering physically does to what is below.
const NOISE_TEXELS = 12.0;
fn nz(world: vec2f, scale: f32, vel: vec2f, t: f32, fp: f32, bias: f32) -> f32 {
  let uv = (world + vel * t) / (scale * 1024.0 / NOISE_TEXELS);
  let texelsPerPixel = fp / scale * NOISE_TEXELS;
  let lod = clamp(log2(max(texelsPerPixel, 1.0)) + bias, 0.0, 8.0);
  return textureSampleLevel(iChannels, iChannelsSampler, uv, iNoiseValue, lod).r;
}

// The big rolling swell. Refraction bends through this alone, not the whole
// skin: a ray built from the finest octave jitters the layer sample points by
// world units between neighbouring pixels, which reads as sparkle, not depth.
fn swell(p: vec2f, t: f32, fp: f32) -> f32 {
  return nz(p, 70.0, vec2f(3.0, 1.7), t, fp, 0.0);
}

// Surface height: three octaves drifting against each other, so the crests
// never settle into a visibly tiling pattern. Slow — this is a viscous liquid,
// and at water speed it reads as a rippling green carpet.
fn skin(p: vec2f, t: f32, fp: f32) -> f32 {
  return swell(p, t, fp) * 0.55
       + nz(p, 24.0, vec2f(-2.2,  2.8), t, fp, 0.0) * 0.30
       + nz(p,  8.0, vec2f( 1.4, -1.9), t, fp, 0.0) * 0.15;
}

fn slime(P: vec3f, viewDir: vec3f, fp: f32) -> vec3f {
  let t = U.iTime;

  // Surface normal differentiated from the skin height field (reusing the swell
  // octave so the center tap is only evaluated once per liquid pixel).
  let e = max(2.0, fp * 1.6);                   // map units between gradient taps
  let s  = swell(P.xz, t, fp);
  let h  = s * 0.55
         + nz(P.xz, 24.0, vec2f(-2.2,  2.8), t, fp, 0.0) * 0.30
         + nz(P.xz,  8.0, vec2f( 1.4, -1.9), t, fp, 0.0) * 0.15;
  let gx = (h - skin(P.xz + vec2f(e, 0.0), t, fp)) / e;
  let gz = (h - skin(P.xz + vec2f(0.0, e), t, fp)) / e;
  let RELIEF = 11.0;                            // gentle: thick liquid, not choppy water
  let N = normalize(vec3f(gx * RELIEF, 1.0, gz * RELIEF));

  // --- layers under the surface --------------------------------------------
  // Offset along the refracted ray (water-ish IOR) so the deeper a layer sits,
  // the more it slides as you move — real parallax, not a scrolling overlay.
  let eL = max(6.0, fp * 3.0);
  let sgx = (s - swell(P.xz + vec2f(eL, 0.0), t, fp)) / eL;
  let sgz = (s - swell(P.xz + vec2f(0.0, eL), t, fp)) / eL;
  let Nlo = normalize(vec3f(sgx * RELIEF, 1.0, sgz * RELIEF));

  let R = refract(viewDir, Nlo, 1.0 / 1.33);
  let murk = nz(P.xz + R.xz * 12.0, 120.0, vec2f( 1.1, -0.9), t, fp, 0.5);
  let body = nz(P.xz + R.xz * 30.0, 300.0, vec2f(-0.5,  0.4), t, fp, 1.0);

  // How much liquid the light has to cross before it comes back out. Biased
  // deep: most of a nukage pool is opaque, and the glow is what leaks through
  // the THIN patches. Reverse that and it turns into a uniform neon slab.
  let thick = 0.30 + 1.70 * (body * 0.62 + murk * 0.38);
  let trans = exp(-ABSORB * thick * 1.5);

  // --- subsurface scattering -----------------------------------------------
  // Wrap diffuse for the soft bleed around the terminator, plus a forward lobe
  // that lights up when you look into the light through the liquid.
  let wrap = clamp(dot(N, SUN) * 0.5 + 0.5, 0.0, 1.0);
  let fwd0 = clamp(dot(viewDir, -SUN) * 0.5 + 0.5, 0.0, 1.0);
  let fwd2 = fwd0 * fwd0;
  let fwd  = fwd2 * fwd2;
  var col = BODY + trans * (wrap * 0.60 + fwd * 0.80) * SCATTER;

  // Particulate caught in the upper layer, lit through the liquid above it.
  col += vec3f(0.06, 0.15, 0.035) * murk * trans.g;

  // --- surface: specular + Fresnel reflection of the same cubemap -----------
  // A real slick is glossy even head-on, so there is a floor under the Fresnel
  // term — without it the pool only shines at grazing angles and reads matte.
  let H = normalize(SUN - viewDir);
  let ndh = max(dot(N, H), 0.0);
  let ndh2 = ndh * ndh; let ndh4 = ndh2 * ndh2; let ndh8 = ndh4 * ndh4; let ndh16 = ndh8 * ndh8;
  let spec = ndh16 * ndh16 * ndh8 * ndh4 * ndh; // exact pow(ndh, 45)
  let mf = 1.0 - max(dot(N, -viewDir), 0.0);
  let mf2 = mf * mf;
  let fres = mf2 * mf2 * mf;
  col = mix(col, env(reflect(viewDir, N)), clamp(0.06 + fres * 0.85, 0.0, 0.62));
  col += vec3f(0.75, 0.95, 0.70) * spec;
  return col;
}
`;

export const LIQUID_PBR_COMMON_GLSL = /* glsl */ `
// iChannel1:
//   faces:
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-px.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-nx.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-py.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-ny.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-pz.png
//     - texture/Cloudy Skyboxes/Cubemap_Sky_22-512x512-nz.png

const vec3 SUN = vec3(0.458, 0.814, 0.356);
const vec3 ABSORB = vec3(3.4, 0.95, 4.2);
const vec3 BODY = vec3(0.020, 0.055, 0.016);
const vec3 SCATTER = vec3(0.42, 0.95, 0.24);
const float NOISE_TEXELS = 12.0;
const float RELIEF = 11.0;

vec3 env(vec3 dir) { return textureLod(iChannel1, dir, 0.0).rgb; }

// scale is a decorrelation distance in MAP UNITS, vel a drift in units/sec —
// see the WGSL half for why this is not parameterised by raw frequency.
float nz(vec2 world, float scale, vec2 vel, float t, float fp, float bias) {
  vec2 uv = (world + vel * t) / (scale * 1024.0 / NOISE_TEXELS);
  float lod = clamp(log2(max(fp / scale * NOISE_TEXELS, 1.0)) + bias, 0.0, 8.0);
  return textureLod(iChannels, vec3(uv, float(iNoiseValue)), lod).r;
}

float swell(vec2 p, float t, float fp) {
  return nz(p, 70.0, vec2(3.0, 1.7), t, fp, 0.0);
}

float skin(vec2 p, float t, float fp) {
  return swell(p, t, fp) * 0.55
       + nz(p, 24.0, vec2(-2.2,  2.8), t, fp, 0.0) * 0.30
       + nz(p,  8.0, vec2( 1.4, -1.9), t, fp, 0.0) * 0.15;
}

vec3 slime(vec3 P, vec3 viewDir, float fp) {
  float t = iTime;

  float e = max(2.0, fp * 1.6);
  float s  = swell(P.xz, t, fp);
  float h  = s * 0.55
           + nz(P.xz, 24.0, vec2(-2.2,  2.8), t, fp, 0.0) * 0.30
           + nz(P.xz,  8.0, vec2( 1.4, -1.9), t, fp, 0.0) * 0.15;
  float gx = (h - skin(P.xz + vec2(e, 0.0), t, fp)) / e;
  float gz = (h - skin(P.xz + vec2(0.0, e), t, fp)) / e;
  vec3 N = normalize(vec3(gx * RELIEF, 1.0, gz * RELIEF));

  float eL = max(6.0, fp * 3.0);
  float sgx = (s - swell(P.xz + vec2(eL, 0.0), t, fp)) / eL;
  float sgz = (s - swell(P.xz + vec2(0.0, eL), t, fp)) / eL;
  vec3 Nlo = normalize(vec3(sgx * RELIEF, 1.0, sgz * RELIEF));

  vec3 R = refract(viewDir, Nlo, 1.0 / 1.33);
  float murk = nz(P.xz + R.xz * 12.0, 120.0, vec2( 1.1, -0.9), t, fp, 0.5);
  float body = nz(P.xz + R.xz * 30.0, 300.0, vec2(-0.5,  0.4), t, fp, 1.0);

  float thick = 0.30 + 1.70 * (body * 0.62 + murk * 0.38);
  vec3 trans = exp(-ABSORB * thick * 1.5);

  float wrap = clamp(dot(N, SUN) * 0.5 + 0.5, 0.0, 1.0);
  float fwd0 = clamp(dot(viewDir, -SUN) * 0.5 + 0.5, 0.0, 1.0);
  float fwd2 = fwd0 * fwd0;
  float fwd  = fwd2 * fwd2;
  vec3 col = BODY + trans * (wrap * 0.60 + fwd * 0.80) * SCATTER;

  col += vec3(0.06, 0.15, 0.035) * murk * trans.g;

  vec3 H = normalize(SUN - viewDir);
  float ndh = max(dot(N, H), 0.0);
  float ndh2 = ndh * ndh; float ndh4 = ndh2 * ndh2; float ndh8 = ndh4 * ndh4; float ndh16 = ndh8 * ndh8;
  float spec = ndh16 * ndh16 * ndh8 * ndh4 * ndh;
  float mf = 1.0 - max(dot(N, -viewDir), 0.0);
  float mf2 = mf * mf;
  float fres = mf2 * mf2 * mf;
  col = mix(col, env(reflect(viewDir, N)), clamp(0.06 + fres * 0.85, 0.0, 0.62));
  col += vec3(0.75, 0.95, 0.70) * spec;
  return col;
}
`;

export const WATER_PBR_EFFECT: {
  name: typeof WATER_PBR_INTERNAL_EFFECT;
  wgsl: string;
  glsl: string;
} = {
  name: WATER_PBR_INTERNAL_EFFECT,
  wgsl: `${LIQUID_PBR_COMMON_WGSL}
fn mainImage(fragCoord: vec2f) -> vec4f {
  let uv = fragCoord / U.iResolution.xy;
  // Early-out BEFORE reading RGBA16F depth (iDepth0) on the ~95-100% of
  // non-liquid pixels (iSurfaceIsLiquid already excludes sky, HUD & weapons).
  if (iWaterPbrEnabled() && iSurfaceIsLiquid(uv)) {
    let d = iDepth0(uv);
    if (d >= 1.0) {
      let P = iWorldPos(uv);
      let viewDir = normalize(P - U.iCamPos);
      let fp = d * (2.0 * U.iTanHalfFovY / U.iResolution.y);
      return vec4f(slime(P, viewDir, fp), 1.0);
    }
  }
  return iColor0(uv);
}`,
  glsl: `${LIQUID_PBR_COMMON_GLSL}
void mainImage(out vec4 fragColor, in vec2 fc) {
  vec2 uv = fc / iResolution.xy;
  if (iWaterPbrEnabled() && iSurfaceIsLiquid(uv)) {
    float d = iDepth0(uv);
    if (d >= 1.0) {
      vec3 P = iWorldPos(uv);
      vec3 viewDir = normalize(P - iCamPos);
      float fp = d * (2.0 * iTanHalfFovY / iResolution.y);
      fragColor = vec4(slime(P, viewDir, fp), 1.0);
      return;
    }
  }
  fragColor = iColor0(uv);
}`,
};
