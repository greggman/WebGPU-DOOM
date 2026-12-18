// World-surface metadata written into the G-buffer, so post-process effects can
// shade by what a surface IS (floor vs wall) and what it DOES (door, lift,
// switch, slime) rather than only by colour and normal. The world analogue of
// spriteid.ts: that file classifies billboards, this one classifies the level.
//
// Only the post-process builds carry it — the plain pages have no G-buffer, so
// buildLevelGeometry omits the extra vertex float there entirely.
//
// Packed into the rgba16uint meta target's .b (which is the mobj type for
// sprites and 0 for world, so the two never collide) as
//
//   .b = kind | flags << 8            (.a & 7 == SID_WORLD identifies world)
//
// and read back in post-process via iSurfaceKind(uv) / iSurfaceHas(uv, kSpc*).
// Integer + point-sampled, so the classification is exact at every silhouette.

import type { DoomMap } from './map.js';

// ---- kind: what the surface IS (3 bits) ------------------------------------
export const SURF_FLOOR = 1;
export const SURF_CEILING = 2;
export const SURF_WALL_UPPER = 3;  // above a lower back ceiling — door faces live here
export const SURF_WALL_MIDDLE = 4; // two-sided middle: grates, fences (masked)
export const SURF_WALL_LOWER = 5;  // below a higher back floor — lift/step fronts
export const SURF_WALL_SOLID = 6;  // one-sided wall, floor to ceiling

// ---- flags: what the surface DOES (8 bits, a MASK) -------------------------
// A mask, not an enum, because these genuinely overlap: the exit switch is
// SWITCH|EXIT, and a slime floor inside a lift sector is DAMAGE|LIFT.
export const SPC_DOOR = 1 << 0;
export const SPC_SWITCH = 1 << 1;   // wall showing an SW1*/SW2* switch texture
export const SPC_LIFT = 1 << 2;     // plat: down-wait-up-stay / perpetual
export const SPC_DAMAGE = 1 << 3;   // nukage / slime / hellslime floor
export const SPC_SECRET = 1 << 4;
export const SPC_TELEPORT = 1 << 5;
export const SPC_EXIT = 1 << 6;
export const SPC_MOVER = 1 << 7;    // any other moving floor/ceiling: stairs, crushers

/**
 * The flags that mean "this geometry moves". These reach every surface of the
 * sector — a door moves its CEILING, a lift its floor, a crusher its ceiling —
 * and cross a two-sided line onto the walls either side of it, so both a door's
 * face and its track are marked.
 */
export const SPC_MOVING = SPC_DOOR | SPC_LIFT | SPC_MOVER;

/**
 * Flags that describe the plane you STAND ON, and so belong to the floor alone.
 *
 * P_PlayerInSpecialSector only fires when mo.z == sector.floorHeight: the nukage
 * is the floor. Neither the wall retaining a slime pit nor the ceiling above it
 * is slime, and marking them would say they were — on E1M1's zigzag channel
 * alone that is 25 quads of BROWNGRN/NUKE24 trim plus the whole sky-lit ceiling.
 */
export const SPC_FLOOR_ONLY = SPC_DAMAGE | SPC_SECRET;

/**
 * Bit 3 of the packed world surface metadata word marks liquid flats
 * (NUKAGE*, FWATER*, SWATER*, LAVA*, BLOOD*, SLIME*). Sits in the unused gap
 * between the 3-bit surface kind (bits 0..2) and the 8-bit SPC_* flags
 * (bits 8..15), so iSurfaceKind() and iSurfaceFlags() remain unchanged.
 */
export const SURF_LIQUID_BIT = 1 << 3;

const LIQUID_FLAT_RE = /^(?:NUKAGE[1-3]|FWATER[1-4]|SWATER[1-4]|LAVA[1-4]|BLOOD[1-3]|SLIME(?:0[1-9]|1[0-2]))$/;

/** True when `name` is one of DOOM / DOOM II's liquid floor flats. */
export function isLiquidFlat(name: string): boolean {
  return LIQUID_FLAT_RE.test(name.toUpperCase());
}

/** kind (3 bits) | liquid (bit 3) | flags (8 bits) << 8 — the world half of the meta target's .b. */
export const packSurface = (kind: number, flags: number, liquid = false): number =>
  (kind & 7) | (liquid ? SURF_LIQUID_BIT : 0) | ((flags & 255) << 8);

// ---- line special tables ---------------------------------------------------
// Straight from p_spec.ts's dispatch — the numbers are magic in the WADs too, so
// keeping them raw is what makes this checkable against P_UseSpecialLine /
// P_CrossSpecialLine. Grouped by which THINKER they start, not by trigger type.

/** Manual doors: no tag, they act on the line's own back sector (EV_VerticalDoor). */
const DOOR_MANUAL = new Set([1, 26, 27, 28, 31, 32, 33, 34, 117, 118]);
/** Tagged doors: EV_DoDoor walks every sector whose tag matches the line's. */
const DOOR_TAGGED = new Set([
  2, 3, 4, 16, 29, 42, 50, 61, 63, 75, 76, 86, 90, 103,
  105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116,
]);
/** Lifts: the plat types that go down and come back (EV_DoPlat/EV_StopPlat). */
const LIFT_TAGGED = new Set([10, 21, 62, 87, 88, 89, 120, 121, 122, 123]);
/** Everything else that moves a floor or ceiling: EV_DoFloor, EV_BuildStairs,
 *  EV_DoCeiling, and the plat RaiseToNearestAndChange types (20/22/95), which
 *  run on a plat thinker but read as a floor raise. */
const MOVER_TAGGED = new Set([
  5, 6, 8, 18, 19, 20, 22, 23, 25, 30, 36, 37, 38, 44, 45, 55, 56, 58, 59, 60,
  64, 65, 69, 70, 71, 72, 73, 74, 77, 82, 83, 84, 91, 92, 93, 94, 95, 96, 98,
  101, 102, 119, 128, 129, 130, 140,
]);
const TELEPORT = new Set([39, 97, 125, 126]);
const EXIT = new Set([11, 51, 52, 124]);

/** Sector specials that hurt you (p_spec.c P_PlayerInSpecialSector). */
const DAMAGE_SECTOR = new Set([4, 5, 7, 11, 16]);
const SECRET_SECTOR = 9;

export interface SurfaceClass {
  /** SPC_* mask per sector index — floors, ceilings, and the walls you see them from. */
  sector: Uint8Array;
  /** SPC_* mask per linedef index — the line's own special (teleport/exit/manual door). */
  line: Uint8Array;
}

/**
 * Classify every sector and linedef once per level.
 *
 * Static for the whole level: the playsim zeroes `special` on its OWN PLine and
 * PSector copies (p_spec.ts), never on map.lineDefs/map.sectors, so a once-only
 * door still reads as a door after it has been triggered — which is what you
 * want for shading. That also means this survives every door/lift geometry
 * rebuild without recomputation.
 */
export function classifySurfaces(map: DoomMap): SurfaceClass {
  const sector = new Uint8Array(map.sectors.length);
  const line = new Uint8Array(map.lineDefs.length);

  for (let i = 0; i < map.sectors.length; i++) {
    const sp = map.sectors[i].special;
    if (DAMAGE_SECTOR.has(sp)) sector[i] |= SPC_DAMAGE;
    if (sp === SECRET_SECTOR) sector[i] |= SPC_SECRET;
  }

  // Tag -> sectors, so a tagged special marks what it will actually move.
  const byTag = new Map<number, number[]>();
  for (let i = 0; i < map.sectors.length; i++) {
    const t = map.sectors[i].tag;
    if (t === 0) continue; // tag 0 is "untagged"; EV_* with tag 0 matches nothing real
    let l = byTag.get(t);
    if (!l) byTag.set(t, l = []);
    l.push(i);
  }

  for (let i = 0; i < map.lineDefs.length; i++) {
    const ld = map.lineDefs[i];
    const sp = ld.special;
    if (sp === 0) continue;

    if (TELEPORT.has(sp)) line[i] |= SPC_TELEPORT;
    if (EXIT.has(sp)) line[i] |= SPC_EXIT;

    if (DOOR_MANUAL.has(sp)) {
      // The line IS the door: its back sector is the closet that lifts.
      line[i] |= SPC_DOOR;
      const backNum = ld.sideNum[1];
      const back = backNum >= 0 ? map.sideDefs[backNum] : undefined;
      if (back) sector[back.sector] |= SPC_DOOR;
      continue;
    }

    const flag = DOOR_TAGGED.has(sp) ? SPC_DOOR
      : LIFT_TAGGED.has(sp) ? SPC_LIFT
      : MOVER_TAGGED.has(sp) ? SPC_MOVER
      : 0;
    if (!flag) continue;
    for (const s of byTag.get(ld.tag) ?? []) sector[s] |= flag;
  }

  return { sector, line };
}

/** The switch names this WAD actually ships BOTH halves of (SW1x and its SW2x
 *  pair) — the same pairing P_InitSwitchList builds, so a wall wearing either
 *  half reads as a button and the classification survives a switch flip. */
export function switchTextures(names: Iterable<string>): Set<string> {
  const all = new Set(names);
  const out = new Set<string>();
  for (const name of all) {
    if (!name.startsWith('SW1')) continue;
    const alt = 'SW2' + name.slice(3);
    if (all.has(alt)) { out.add(name); out.add(alt); }
  }
  return out;
}
