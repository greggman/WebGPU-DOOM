// Per-material shading driven by the surface G-buffer (src/surfaceid.ts).
//
// The level renders normally, except for two materials the meta target lets us
// pick out exactly:
//
//   sky    (category 0 — the backdrop pass)  -> a cubemap along the view ray,
//                                               like the `chrome` effect
//   liquid (iSurfaceIsLiquid — NUKAGE/FWATER/LAVA/BLOOD/SLIME when Water PBR
//           toggle is enabled)               -> a thick, layered procedural liquid
//
// The liquid shader (shared with src/water-pbr.ts) is FULLY PROCEDURAL: it
// never reads iColor0. When Water/Liquid Realtime PBR is OFF (default),
// liquid surfaces keep their classic vanilla DOOM flat rendering.

import type { PostEffect } from './effect.js';
import { LIQUID_PBR_COMMON_WGSL, LIQUID_PBR_COMMON_GLSL } from '../water-pbr.js';

export const materials: PostEffect = {
  name: 'materials',
  scope: 'surface',
  defaultOnOverlay: false,
  author: 'Claude',
  src: 'https://github.com/spite/sketch',
  license: 'MIT',
  licenseUrl: 'https://github.com/spite/sketch/blob/master/LICENSE',
  wgsl: `${LIQUID_PBR_COMMON_WGSL}
fn mainImage(fragCoord: vec2f) -> vec4f {
  let uv = fragCoord / U.iResolution.xy;
  let src = iColor0(uv);
  let d = iDepth0(uv);
  if (d < 1.0) { return src; }                  // HUD / weapon: leave alone

  let P = iWorldPos(uv);
  let viewDir = normalize(P - U.iCamPos);

  // Sky is the only thing that writes category 0 with real depth. Point-sampled,
  // so the horizon stays crisp against the geometry in front of it.
  if (iSpriteCategory(uv) < 0.5) { return vec4f(env(viewDir), 1.0); }

  // Water/liquid realtime PBR is OFF by default and controlled by the UI toggle
  // (iWaterPbrEnabled()). When enabled, liquid flats shade procedurally.
  if (iWaterPbrEnabled() && iSurfaceIsLiquid(uv)) {
    let fp = d * (2.0 * U.iTanHalfFovY / U.iResolution.y);   // world size of one pixel
    return vec4f(slime(P, viewDir, fp), 1.0);
  }

  return src;
}`,
  glsl: `${LIQUID_PBR_COMMON_GLSL}
void mainImage(out vec4 fragColor, in vec2 fc) {
  vec2 uv = fc / iResolution.xy;
  vec4 src = iColor0(uv);
  float d = iDepth0(uv);
  if (d < 1.0) { fragColor = src; return; }

  vec3 P = iWorldPos(uv);
  vec3 viewDir = normalize(P - iCamPos);

  if (iSpriteCategory(uv) < 0.5) { fragColor = vec4(env(viewDir), 1.0); return; }

  if (iWaterPbrEnabled() && iSurfaceIsLiquid(uv)) {
    float fp = d * (2.0 * iTanHalfFovY / iResolution.y);
    fragColor = vec4(slime(P, viewDir, fp), 1.0);
    return;
  }

  fragColor = src;
}`,
};
