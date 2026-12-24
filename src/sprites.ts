// Sprite lump indexing. Ported from linuxdoom-1.10/r_things.c
// (R_InitSpriteDefs / R_InstallSpriteLump).
//
// DOOM encodes sprite metadata in the lump NAME, not in a table:
//   TROOA1     -> sprite TROO, frame A, rotation 1
//   TROOA2A8   -> sprite TROO, frame A rotation 2, and frame A rotation 8
//                 MIRRORED (the second pair is always installed flipped)
//   TROOA0     -> rotation 0: one lump serves all 8 angles (no rotations)
//
// Rotation 1 faces the viewer; they run counter-clockwise. A frame either has
// rotation 0 (angle-independent) or all 8 rotations -- vanilla I_Errors on a
// mix, and so do we, because a mixed frame means the WAD is malformed.

import type { Wad } from './wad.js';
import type { PMobj, PSector } from './p_local.js';
import { MF, MT, sprNames, states } from './info.js';
import { FRACUNIT } from './m_fixed.js';
import { mapYToWorldZ } from './level.js';
import { SID_ENEMY, SID_POWERUP, SID_EFFECT } from './spriteid.js';
import { SPRITE_FLOATS } from './renderer.js';

export interface SpriteFrame {
  /** False if rotation 0: one lump for every angle. */
  rotate: boolean;
  /** Lump number per rotation; all 8 identical when rotate is false. */
  lump: number[];
  /** Whether each rotation renders mirrored. */
  flip: boolean[];
  /** Patch height per rotation (patch_t header). */
  height: number[];
  /** Patch topOffset per rotation (patch_t header). */
  topOffset: number[];
}

export interface SpriteDef {
  name: string;
  frames: SpriteFrame[];
}

function newFrame(): SpriteFrame {
  return {
    rotate: false,
    lump: new Array(8).fill(-1),
    flip: new Array(8).fill(false),
    height: new Array(8).fill(0),
    topOffset: new Array(8).fill(0),
  };
}

/**
 * Sprite lumps in load order, merged across every S_START/S_END (and the
 * SS_START/SS_END spelling some PWAD tools emit) namespace of every source.
 *
 * Vanilla only looks between the last S_START and the last S_END, so a PWAD
 * carrying its own sprite markers would hide every IWAD sprite it doesn't
 * replace. Instead each name resolves last-wins: a later namespace's lump
 * replaces an earlier one of the same name, and a later same-named lump
 * outside any markers (what W_CheckNumForName would return) replaces it too.
 * Base frames the overlay doesn't touch are kept.
 */
export function spriteNamespaceLumps(wad: Pick<Wad, 'lumps' | 'checkNumForName'>): number[] {
  const byName = new Map<string, number>();
  let sawStart = false;
  let sawEnd = false;
  let inside = false;
  for (let l = 0; l < wad.lumps.length; l++) {
    const name = wad.lumps[l].name;
    if (name === 'S_START' || name === 'SS_START') { inside = true; sawStart = true; continue; }
    if (name === 'S_END' || name === 'SS_END') { inside = false; sawEnd = true; continue; }
    if (!inside || name.length < 6) continue;
    byName.set(name, l);
  }
  if (!sawStart || !sawEnd) throw new Error('WAD has no S_START/S_END');
  const out: number[] = [];
  for (const [name, l] of byName) {
    const latest = wad.checkNumForName(name);
    out.push(latest > l ? latest : l);
  }
  return out.sort((a, b) => a - b);
}

export function initSpriteDefs(wad: Wad): Map<string, SpriteDef> {
  const lumps = spriteNamespaceLumps(wad);

  // sprite name -> frame index -> frame. Frames are sparse until we know
  // maxframe, so collect into a map first.
  const acc = new Map<string, Map<number, SpriteFrame>>();
  // Per frame: which WAD source installed each rotation, and which source (if
  // any) installed a rotation-0 lump. Conflicts within one source mean the WAD
  // is malformed (vanilla I_Errors); a later source simply replaces.
  const rotSrc = new Map<SpriteFrame, number[]>();
  const rot0Src = new Map<SpriteFrame, number>();

  const install = (
    sprName: string,
    frame: number,
    rotation: number,
    lump: number,
    flipped: boolean,
    height: number,
    topOffset: number,
  ): void => {
    if (frame >= 29 || rotation > 8) {
      throw new Error(`bad sprite frame chars in ${wad.lumps[lump].name}`);
    }
    const src = wad.lumps[lump].sourceIndex;
    let frames = acc.get(sprName);
    if (!frames) { frames = new Map(); acc.set(sprName, frames); }
    let f = frames.get(frame);
    if (!f) {
      f = newFrame();
      frames.set(frame, f);
      rotSrc.set(f, new Array(8).fill(-1));
    }
    const srcs = rotSrc.get(f)!;
    const frameChar = String.fromCharCode(65 + frame);

    if (rotation === 0) {
      if (f.rotate && srcs.includes(src)) {
        throw new Error(`${sprName} frame ${frameChar}: rotations and a rot=0 lump`);
      }
      rot0Src.set(f, src);
      f.rotate = false;
      for (let r = 0; r < 8; r++) {
        f.lump[r] = lump;
        f.flip[r] = flipped;
        f.height[r] = height;
        f.topOffset[r] = topOffset;
        srcs[r] = src;
      }
      return;
    }

    const r0 = rot0Src.get(f);
    if (r0 !== undefined) {
      if (r0 === src) {
        throw new Error(`${sprName} frame ${frameChar}: rotations and a rot=0 lump`);
      }
      // A later source switches an angle-independent frame to 8 rotations:
      // start the frame over rather than mixing in the old rot-0 lump.
      rot0Src.delete(f);
      f.lump.fill(-1);
      f.flip.fill(false);
      srcs.fill(-1);
    }
    f.rotate = true;
    const r = rotation - 1;
    if (f.lump[r] !== -1 && srcs[r] === src) {
      throw new Error(`${sprName} frame ${frameChar} rot ${rotation}: two lumps mapped`);
    }
    f.lump[r] = lump;
    f.flip[r] = flipped;
    f.height[r] = height;
    f.topOffset[r] = topOffset;
    srcs[r] = src;
  };

  for (const l of lumps) {
    const name = wad.lumps[l].name;

    const raw = wad.lumpNum(l);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const height = raw.byteLength >= 8 ? view.getInt16(2, true) : 0;
    const topOffset = raw.byteLength >= 8 ? view.getInt16(6, true) : 0;

    const sprName = name.slice(0, 4);
    install(sprName, name.charCodeAt(4) - 65, name.charCodeAt(5) - 48, l, false, height, topOffset);

    // Second pair, if present, is the mirrored view.
    if (name.length >= 8) {
      install(sprName, name.charCodeAt(6) - 65, name.charCodeAt(7) - 48, l, true, height, topOffset);
    }
  }

  const out = new Map<string, SpriteDef>();
  for (const [name, frames] of acc) {
    const maxFrame = Math.max(...frames.keys());
    const list: SpriteFrame[] = [];
    for (let i = 0; i <= maxFrame; i++) {
      const f = frames.get(i);
      if (!f) throw new Error(`${name}: frame ${String.fromCharCode(65 + i)} missing`);
      if (f.rotate) {
        for (let r = 0; r < 8; r++) {
          if (f.lump[r] === -1) {
            throw new Error(`${name}: frame ${String.fromCharCode(65 + i)} missing rotation ${r + 1}`);
          }
        }
      }
      list.push(f);
    }
    out.set(name, { name, frames: list });
  }
  return out;
}

/**
 * Pick the rotation for a sprite seen from `viewAngle` while it faces
 * `objAngle`. r_things.c R_ProjectSprite:
 *   rot = (viewangle - objangle + (ANG45/2)*9) >> 29
 * Angles here are radians; the constant biases so rotation 1 faces the viewer.
 */
export function spriteRotation(objAngle: number, viewAngle: number): number {
  const TAU = Math.PI * 2;
  let a = viewAngle - objAngle + (TAU / 8) * 4.5;
  a = ((a % TAU) + TAU) % TAU;
  return Math.floor((a / TAU) * 8) & 7;
}

/**
 * Exact 50-entry fuzzoffset sign sequence from linuxdoom-1.10/r_draw.c.
 * In R_DrawFuzzColumn, +1 reads the un-darkened framebuffer row below and
 * darkens once via COLORMAP[6], while -1 reads the already-darkened row above
 * and darkens again, cascading down the column.
 */
export const FUZZ_SIGN: readonly number[] = [
  1, -1, 1, -1, 1, 1, -1,
  1, 1, -1, 1, 1, 1, -1,
  1, 1, 1, -1, -1, -1, -1,
  1, -1, -1, 1, 1, 1, 1, -1,
  1, -1, 1, 1, -1, 1, 1, 1,
  -1, -1, 1, 1, 1, -1, 1,
  1, 1, -1, 1, -1, -1,
];

/** Per-step brightness ratio of COLORMAP[6] (26/32 = 0.8125). */
const FUZZ_STEP_SCALE = 26 / 32;

/** Closed-form virtual-row sample offset for each entry in FUZZ_SIGN. */
export const FUZZ_DY: readonly number[] = FUZZ_SIGN.map((_, i) => {
  let k = 0;
  while (FUZZ_SIGN[(i - k + FUZZ_SIGN.length) % FUZZ_SIGN.length] === -1) k++;
  return 1 - k;
});

/** Closed-form COLORMAP[6] cascade darkening multiplier for each entry in FUZZ_SIGN. */
export const FUZZ_DARKEN: readonly number[] = FUZZ_SIGN.map((_, i) => {
  let k = 0;
  while (FUZZ_SIGN[(i - k + FUZZ_SIGN.length) % FUZZ_SIGN.length] === -1) k++;
  return Number(Math.pow(FUZZ_STEP_SCALE, 1 + k).toFixed(4));
});

/** Flags that opt a mobj out of floor-clipping vertical sprite lift. */
const NO_LIFT_FLAGS = MF.MF_NOGRAVITY | MF.MF_MISSILE | MF.MF_SPAWNCEILING;

/**
 * Whether a mobj should be rendered as a 3D world sprite.
 * Skips the local player, removed mobjs, S_NULL (state 0, e.g. MT_TELEPORTMAN),
 * and MF_NOSECTOR markers.
 */
export function isRenderableMobj(
  mo: Pick<PMobj, 'player' | 'removed' | 'state' | 'flags'>,
): boolean {
  if (mo.player || mo.removed) return false;
  if (mo.state === 0 /* S_NULL */) return false;
  if (mo.flags & MF.MF_NOSECTOR) return false;
  return true;
}

/**
 * Floor-clipping vertical lift for Z-buffered 3D sprite billboards.
 *
 * Vanilla DOOM's software renderer paints sprites over floors without depth
 * testing, so grounded actor/corpse/item patches intentionally extend 1-5 map
 * units below `mo.z` (`height > topOffset`) for 2.5D grounding perspective.
 * In a depth-buffered GPU renderer the floor plane would slice off feet and
 * half of flat corpses (e.g. POL5: height=10, topOffset=5).
 *
 * Never lift airborne things (`mo.z > mo.floorZ`), projectiles/explosions
 * (`MF_MISSILE` / `MF_NOGRAVITY`), puffs/fog (`MF_NOGRAVITY`), blood
 * (`MT_BLOOD`), or ceiling-hanging things (`MF_SPAWNCEILING`). For grounded
 * things, clamp lift so the sprite's top edge never penetrates `mo.ceilingZ`.
 */
export function computeSpriteLift(
  mo: Pick<PMobj, 'flags' | 'type' | 'z' | 'floorZ' | 'ceilingZ'>,
  spriteHeight: number,
  topOffset: number,
): number {
  if (mo.flags & NO_LIFT_FLAGS) return 0;
  if (mo.type === MT.MT_BLOOD) return 0;
  if (mo.z > mo.floorZ) return 0;
  const rawLift = Math.max(0, spriteHeight - topOffset);
  if (rawLift === 0) return 0;
  const z = mo.z / FRACUNIT;
  const ceil = mo.ceilingZ / FRACUNIT;
  const maxHeadroom = Math.max(0, ceil - (z + topOffset));
  return Math.min(rawLift, maxHeadroom);
}

interface FuzzEntry {
  x: number;
  y: number;
  z: number;
  layer: number;
  flags: number;
  light: number;
  distSq: number;
}

export interface SpriteBuildResult {
  opaqueCount: number;
  fuzzCount: number;
}

/**
 * Build the per-frame sprite instance array partitioned into two contiguous
 * slices: opaque sprites `[0 .. opaqueCount)` followed by `MF_SHADOW` fuzz
 * sprites `[opaqueCount .. opaqueCount + fuzzCount)` sorted back-to-front.
 */
export function buildSpriteList(
  sectors: readonly PSector[],
  spriteDefs: Map<string, SpriteDef>,
  wad: Pick<Wad, 'lumps'>,
  spriteLayerOf: (name: string) => number | undefined,
  viewX: number,
  viewY: number,
  instances: Float32Array,
  maxSprites: number,
  onMissingLayer?: (lump: number, name: string) => void,
): SpriteBuildResult {
  let opaqueCount = 0;
  const fuzzQueue: FuzzEntry[] = [];

  for (const sec of sectors) {
    let mo = sec.thingList;
    while (mo) {
      if (!isRenderableMobj(mo)) { mo = mo.snext; continue; }
      const st = states[mo.state];
      const def = spriteDefs.get(sprNames[st.sprite]);
      const sf = def?.frames[st.frame];
      if (!sf) { mo = mo.snext; continue; }

      const rot = sf.rotate
        ? spriteRotation(mo.angle / 4294967296 * Math.PI * 2, Math.atan2(mo.y - viewY, mo.x - viewX))
        : 0;
      const lump = sf.lump[rot];
      const layer = lump >= 0 ? spriteLayerOf(wad.lumps[lump].name) : undefined;
      if (layer === undefined) {
        if (lump >= 0 && onMissingLayer) onMissingLayer(lump, wad.lumps[lump].name);
        mo = mo.snext;
        continue;
      }

      const x = mo.x / FRACUNIT;
      const y = mo.z / FRACUNIT + computeSpriteLift(mo, sf.height[rot], sf.topOffset[rot]);
      const z = mapYToWorldZ(mo.y / FRACUNIT);
      // flags field (packed into a f32, all integer, < 2^24 so exact):
      //   bit 0     = mirrored, bit 1 = MF_SHADOW (spectre fuzz)
      //   bits 2-4  = G-buffer category (SID_*) for post-process recolouring
      //   bits 5-7  = sprite rotation 0..7 (which of the 8 facings is shown)
      //   bits 8-15 = mobj type (MT_*, ~0..137) for per-type effects
      const sid = mo.flags & MF.MF_COUNTKILL ? SID_ENEMY : mo.flags & MF.MF_SPECIAL ? SID_POWERUP : SID_EFFECT;
      const isShadow = (mo.flags & MF.MF_SHADOW) !== 0;
      const flags = (sf.flip[rot] ? 1 : 0) | (isShadow ? 2 : 0) | (sid << 2) | (rot << 5) | (mo.type << 8);
      const light = st.fullbright ? -1 : Math.max(0, Math.min(15, (mo.sector?.lightLevel ?? 255) >> 4));

      if (isShadow) {
        const dx = (mo.x - viewX) / FRACUNIT;
        const dy = (mo.y - viewY) / FRACUNIT;
        fuzzQueue.push({ x, y, z, layer, flags, light, distSq: dx * dx + dy * dy });
      } else if (opaqueCount < maxSprites) {
        const o = opaqueCount * SPRITE_FLOATS;
        instances[o + 0] = x;
        instances[o + 1] = y;
        instances[o + 2] = z;
        instances[o + 3] = layer;
        instances[o + 4] = flags;
        instances[o + 5] = light;
        opaqueCount++;
      }

      mo = mo.snext;
    }
  }

  let fuzzCount = 0;
  if (fuzzQueue.length > 0 && opaqueCount < maxSprites) {
    // Draw fuzz sprites back-to-front so overlapping Spectres order cleanly.
    fuzzQueue.sort((a, b) => b.distSq - a.distSq);
    const limit = Math.min(fuzzQueue.length, maxSprites - opaqueCount);
    for (let i = 0; i < limit; i++) {
      const f = fuzzQueue[i];
      const o = (opaqueCount + i) * SPRITE_FLOATS;
      instances[o + 0] = f.x;
      instances[o + 1] = f.y;
      instances[o + 2] = f.z;
      instances[o + 3] = f.layer;
      instances[o + 4] = f.flags;
      instances[o + 5] = f.light;
    }
    fuzzCount = limit;
  }

  return { opaqueCount, fuzzCount };
}
