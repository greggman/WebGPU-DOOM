// Recolour world geometry by what each surface IS and DOES (see
// src/surfaceid.ts), read crisp from the meta target. The world counterpart of
// spriteid.ts — that one paints billboards by category, this one paints walls,
// floors and ceilings by kind, then overrides anything with a special:
//
//   floors blue, ceilings purple, walls grey-green by which slot they fill,
//   then doors orange, lifts cyan, switches magenta, slime green, exits red.
//
// Sprites and the HUD keep their own colour so the level reads normally around
// the classification.

import type { PostEffect } from './effect.js';

export const surfaceId: PostEffect = {
  name: 'Surface ID',
  scope: 'surface',
  author: 'Claude',
  wgsl: `fn surfTint(kind: f32) -> vec3f {
    if (kind < 1.5) { return vec3f(0.15, 0.35, 1.0); }   // 1 floor       -> blue
    if (kind < 2.5) { return vec3f(0.6, 0.2, 0.9); }     // 2 ceiling     -> purple
    if (kind < 3.5) { return vec3f(0.5, 0.65, 0.5); }    // 3 wall upper  -> pale green
    if (kind < 4.5) { return vec3f(0.9, 0.9, 0.55); }    // 4 wall middle -> sand
    if (kind < 5.5) { return vec3f(0.3, 0.5, 0.35); }    // 5 wall lower  -> dark green
    return vec3f(0.7, 0.7, 0.72);                        // 6 wall solid  -> grey
  }
  fn mainImage(fragCoord: vec2f) -> vec4f {
    let uv = fragCoord / U.iResolution.xy;
    let c = iColor0(uv).rgb;
    let luma = dot(c, vec3f(0.299, 0.587, 0.114));
    let kind = iSurfaceKind(uv);
    if (kind < 0.5) { return vec4f(c, 1.0); }            // sprites / HUD / sky untouched

    var tint = surfTint(kind);
    // Specials win over the plain kind, most-interesting last.
    if (iSurfaceHas(uv, kSpcMover))    { tint = vec3f(0.45, 0.45, 0.9); }
    if (iSurfaceHas(uv, kSpcDamage))   { tint = vec3f(0.35, 1.0, 0.15); }
    if (iSurfaceHas(uv, kSpcSecret))   { tint = vec3f(1.0, 1.0, 0.3); }
    if (iSurfaceHas(uv, kSpcTeleport)) { tint = vec3f(0.2, 1.0, 1.0); }
    if (iSurfaceHas(uv, kSpcLift))     { tint = vec3f(0.1, 0.8, 0.95); }
    if (iSurfaceHas(uv, kSpcDoor))     { tint = vec3f(1.0, 0.55, 0.1); }
    if (iSurfaceHas(uv, kSpcSwitch))   { tint = vec3f(1.0, 0.15, 0.85); }
    if (iSurfaceHas(uv, kSpcExit))     { tint = vec3f(1.0, 0.1, 0.1); }
    return vec4f(tint * (0.3 + 0.7 * luma), 1.0);
  }`,
  glsl: `vec3 surfTint(float kind) {
    if (kind < 1.5) return vec3(0.15, 0.35, 1.0);
    if (kind < 2.5) return vec3(0.6, 0.2, 0.9);
    if (kind < 3.5) return vec3(0.5, 0.65, 0.5);
    if (kind < 4.5) return vec3(0.9, 0.9, 0.55);
    if (kind < 5.5) return vec3(0.3, 0.5, 0.35);
    return vec3(0.7, 0.7, 0.72);
  }
  void mainImage(out vec4 col, in vec2 fc) {
    vec2 uv = fc / iResolution.xy;
    vec3 c = iColor0(uv).rgb;
    float luma = dot(c, vec3(0.299, 0.587, 0.114));
    float kind = iSurfaceKind(uv);
    if (kind < 0.5) { col = vec4(c, 1.0); return; }

    vec3 tint = surfTint(kind);
    if (iSurfaceHas(uv, kSpcMover))    tint = vec3(0.45, 0.45, 0.9);
    if (iSurfaceHas(uv, kSpcDamage))   tint = vec3(0.35, 1.0, 0.15);
    if (iSurfaceHas(uv, kSpcSecret))   tint = vec3(1.0, 1.0, 0.3);
    if (iSurfaceHas(uv, kSpcTeleport)) tint = vec3(0.2, 1.0, 1.0);
    if (iSurfaceHas(uv, kSpcLift))     tint = vec3(0.1, 0.8, 0.95);
    if (iSurfaceHas(uv, kSpcDoor))     tint = vec3(1.0, 0.55, 0.1);
    if (iSurfaceHas(uv, kSpcSwitch))   tint = vec3(1.0, 0.15, 0.85);
    if (iSurfaceHas(uv, kSpcExit))     tint = vec3(1.0, 0.1, 0.1);
    col = vec4(tint * (0.3 + 0.7 * luma), 1.0);
  }`,
};
