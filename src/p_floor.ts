// Plane movement. Ported from linuxdoom-1.10/p_floor.c (T_MovePlane).
//
// Every moving floor, ceiling, door, lift and crusher goes through this one
// function. It moves a plane one step toward `dest` and reports whether it
// arrived, was blocked by something it would crush, or is still going.

import { P_AddThinker, P_RemoveThinker, type Thinker } from './p_tick.js';
import { S_StartSound } from './s_sound.js';
import {
  getNextSector,
  P_FindLowestFloorSurrounding, P_FindHighestFloorSurrounding,
  P_FindNextHighestFloor, P_FindLowestCeilingSurrounding,
} from './p_sectors.js';
import type { PSector, PLine } from './p_local.js';
import type { PlaysimMap } from './p_setup.js';

/** p_spec.h result. */
export const enum MoveResult {
  Ok = 0,
  Crushed = 1,
  PastDest = 2,
}

export const FLOOR = 0;
export const CEILING = 1;

export interface FloorEnv {
  /** p_map.c P_ChangeSector — true if a mobj is being crushed. */
  changeSector: (sector: PSector, crunch: boolean) => boolean;
  /** Wall texture height in map units, for FloorType.RaiseToTexture. */
  textureHeight?: (name: string) => number | undefined;
}
let env: FloorEnv;
export function P_SetFloorEnv(e: FloorEnv): void {
  env = e;
}

/** p_spec.h. */
export const FLOORSPEED = 65536; // FRACUNIT

/** p_spec.h floor_e. */
export const enum FloorType {
  LowerFloor = 0,
  LowerFloorToLowest = 1,
  TurboLower = 2,
  RaiseFloor = 3,
  RaiseFloorToNearest = 4,
  RaiseToTexture = 5,
  LowerAndChange = 6,
  RaiseFloor24 = 7,
  RaiseFloor24AndChange = 8,
  RaiseFloorCrush = 9,
  RaiseFloorTurbo = 10,
  DonutRaise = 11,
  RaiseFloor512 = 12,
}

export interface FloorMove {
  thinker: Thinker;
  type: FloorType;
  crush: boolean;
  sector: PSector;
  /** 1 up, -1 down. */
  direction: number;
  newSpecial: number;
  texture: string;
  floorDestHeight: number;
  speed: number;
}

/**
 * T_MovePlane. `direction` is 1 up, -1 down.
 *
 * Note the asymmetry: a plane blocked by a mobj reverts to its previous height
 * and reports Crushed — EXCEPT a ceiling moving UP, where vanilla #if 0's out
 * the revert entirely. So rising ceilings never get blocked, and that's the
 * shipped behaviour, not an oversight to fix.
 */
export function T_MovePlane(
  sector: PSector,
  speed: number,
  dest: number,
  crush: boolean,
  floorOrCeiling: number,
  direction: number,
): MoveResult {
  if (floorOrCeiling === FLOOR) {
    if (direction === -1) {
      if (sector.floorHeight - speed < dest) {
        const lastPos = sector.floorHeight;
        sector.floorHeight = dest;
        if (env.changeSector(sector, crush)) {
          sector.floorHeight = lastPos;
          env.changeSector(sector, crush);
        }
        return MoveResult.PastDest;
      }
      const lastPos = sector.floorHeight;
      sector.floorHeight = (sector.floorHeight - speed) | 0;
      if (env.changeSector(sector, crush)) {
        sector.floorHeight = lastPos;
        env.changeSector(sector, crush);
        return MoveResult.Crushed;
      }
      return MoveResult.Ok;
    }

    // direction === 1
    if (sector.floorHeight + speed > dest) {
      const lastPos = sector.floorHeight;
      sector.floorHeight = dest;
      if (env.changeSector(sector, crush)) {
        sector.floorHeight = lastPos;
        env.changeSector(sector, crush);
      }
      return MoveResult.PastDest;
    }
    const lastPos = sector.floorHeight;
    sector.floorHeight = (sector.floorHeight + speed) | 0;
    if (env.changeSector(sector, crush)) {
      // A rising floor that would crush still crushes if `crush` is set —
      // it only reverts when it isn't.
      if (crush) return MoveResult.Crushed;
      sector.floorHeight = lastPos;
      env.changeSector(sector, crush);
      return MoveResult.Crushed;
    }
    return MoveResult.Ok;
  }

  // CEILING
  if (direction === -1) {
    if (sector.ceilingHeight - speed < dest) {
      const lastPos = sector.ceilingHeight;
      sector.ceilingHeight = dest;
      if (env.changeSector(sector, crush)) {
        sector.ceilingHeight = lastPos;
        env.changeSector(sector, crush);
      }
      return MoveResult.PastDest;
    }
    const lastPos = sector.ceilingHeight;
    sector.ceilingHeight = (sector.ceilingHeight - speed) | 0;
    if (env.changeSector(sector, crush)) {
      if (crush) return MoveResult.Crushed;
      sector.ceilingHeight = lastPos;
      env.changeSector(sector, crush);
      return MoveResult.Crushed;
    }
    return MoveResult.Ok;
  }

  // direction === 1
  if (sector.ceilingHeight + speed > dest) {
    const lastPos = sector.ceilingHeight;
    sector.ceilingHeight = dest;
    if (env.changeSector(sector, crush)) {
      sector.ceilingHeight = lastPos;
      env.changeSector(sector, crush);
    }
    return MoveResult.PastDest;
  }
  sector.ceilingHeight = (sector.ceilingHeight + speed) | 0;
  // Vanilla #if 0's the crush check here: a ceiling moving UP is never blocked.
  env.changeSector(sector, crush);
  return MoveResult.Ok;
}

/** p_spec.h stair_e. */
export const enum StairType { Build8 = 0, Turbo16 = 1 }

// ---------------------------------------------------------------------------
// Moving floors. p_floor.c T_MoveFloor / EV_DoFloor.
// ---------------------------------------------------------------------------

let level: PlaysimMap;
export function P_SetFloorLevel(l: PlaysimMap): void {
  level = l;
}

let floorLevelTimeFn: () => number = () => 0;
export function P_SetFloorLevelTime(fn: () => number): void {
  floorLevelTimeFn = fn;
}

/** T_MoveFloor. */
export function T_MoveFloor(floor: FloorMove): void {
  const res = T_MovePlane(floor.sector, floor.speed, floor.floorDestHeight,
                          floor.crush, FLOOR, floor.direction);

  if (!(floorLevelTimeFn() & 7)) {
    S_StartSound(floor.sector.soundOrg, 'sfx_stnmov');
  }

  if (res === MoveResult.PastDest) {
    floor.sector.specialData = null;

    // Only donutRaise (going up) and lowerAndChange (going down) rewrite the
    // sector — and each only in its own direction.
    if (floor.direction === 1 && floor.type === FloorType.DonutRaise) {
      floor.sector.special = floor.newSpecial;
      floor.sector.floorPic = floor.texture;
    } else if (floor.direction === -1 && floor.type === FloorType.LowerAndChange) {
      floor.sector.special = floor.newSpecial;
      floor.sector.floorPic = floor.texture;
    }

    P_RemoveThinker(floor.thinker);
    S_StartSound(floor.sector.soundOrg, 'sfx_pstop');
  }
}

/** EV_DoFloor. */
export function EV_DoFloor(line: PLine, floorType: FloorType): boolean {
  let rtn = false;

  for (const sec of level.sectors) {
    if (sec.tag !== line.tag) continue;
    if (sec.specialData) continue; // already moving

    rtn = true;
    const floor: FloorMove = {
      thinker: { removed: false, tick: null },
      type: floorType,
      crush: false,
      sector: sec,
      direction: 1,
      newSpecial: 0,
      texture: sec.floorPic,
      floorDestHeight: 0,
      speed: FLOORSPEED,
    };
    floor.thinker.tick = () => T_MoveFloor(floor);
    floor.thinker.save = { kind: 'floor', data: floor };
    sec.specialData = floor;
    P_AddThinker(floor.thinker);

    switch (floorType) {
      case FloorType.LowerFloor:
        floor.direction = -1;
        floor.floorDestHeight = P_FindHighestFloorSurrounding(level, sec);
        break;

      case FloorType.LowerFloorToLowest:
        floor.direction = -1;
        floor.floorDestHeight = P_FindLowestFloorSurrounding(level, sec);
        break;

      case FloorType.TurboLower:
        floor.direction = -1;
        floor.speed = FLOORSPEED * 4;
        floor.floorDestHeight = P_FindHighestFloorSurrounding(level, sec);
        // Stops 8 above the neighbour — unless it's already there.
        if (floor.floorDestHeight !== sec.floorHeight) {
          floor.floorDestHeight = (floor.floorDestHeight + 8 * 65536) | 0;
        }
        break;

      case FloorType.RaiseFloorCrush:
      case FloorType.RaiseFloor:
        floor.crush = floorType === FloorType.RaiseFloorCrush;
        floor.direction = 1;
        floor.floorDestHeight = P_FindLowestCeilingSurrounding(level, sec);
        if (floor.floorDestHeight > sec.ceilingHeight) floor.floorDestHeight = sec.ceilingHeight;
        // A crushing floor stops 8 short so it pins you rather than sealing.
        if (floorType === FloorType.RaiseFloorCrush) {
          floor.floorDestHeight = (floor.floorDestHeight - 8 * 65536) | 0;
        }
        break;

      case FloorType.RaiseFloorTurbo:
        floor.direction = 1;
        floor.speed = FLOORSPEED * 4;
        floor.floorDestHeight = P_FindNextHighestFloor(level, sec, sec.floorHeight);
        break;

      case FloorType.RaiseFloorToNearest:
        floor.direction = 1;
        floor.floorDestHeight = P_FindNextHighestFloor(level, sec, sec.floorHeight);
        break;

      case FloorType.RaiseFloor24:
        floor.direction = 1;
        floor.floorDestHeight = (sec.floorHeight + 24 * 65536) | 0;
        break;

      case FloorType.RaiseFloor512:
        floor.direction = 1;
        floor.floorDestHeight = (sec.floorHeight + 512 * 65536) | 0;
        break;

      case FloorType.RaiseFloor24AndChange:
        floor.direction = 1;
        floor.floorDestHeight = (sec.floorHeight + 24 * 65536) | 0;
        sec.floorPic = line.frontSector!.floorPic;
        sec.special = line.frontSector!.special;
        break;

      case FloorType.LowerAndChange:
        floor.direction = -1;
        floor.floorDestHeight = P_FindLowestFloorSurrounding(level, sec);
        floor.texture = sec.floorPic;
        for (const li of sec.lineIndices) {
          const other = getNextSector(level.lines[li], sec);
          if (other && other.floorHeight === floor.floorDestHeight) {
            floor.texture = other.floorPic;
            floor.newSpecial = other.special;
            break;
          }
        }
        break;

      case FloorType.RaiseToTexture: {
        // Raises by the shortest lower texture around the sector's two-sided lines.
        let minSize = 0x7fffffff;
        for (const li of sec.lineIndices) {
          const l = level.lines[li];
          if (!(l.flags & 4 /* ML_TWOSIDED */)) continue;
          for (const sn of l.sideNum) {
            if (sn < 0) continue;
            const sd = level.source.sideDefs[sn];
            if (!sd || !sd.bottomTexture || sd.bottomTexture === '-') continue;
            const h = env.textureHeight?.(sd.bottomTexture);
            if (h !== undefined && h < minSize) minSize = h;
          }
        }
        floor.direction = 1;
        floor.floorDestHeight = minSize < 0x7fffffff
          ? (sec.floorHeight + (minSize << 16)) | 0
          : sec.floorHeight;
        break;
      }

      default:
        break;
    }
  }
  return rtn;
}

/**
 * EV_BuildStairs: the classic rising staircase.
 *
 * The chaining rule is the trick: from each step, find a two-sided line whose
 * FRONT is the current sector, and whose BACK has the SAME floor texture. That
 * back sector becomes the next step, one stairsize higher. A different texture
 * ends the run — which is how mappers control where a staircase stops.
 */
export function EV_BuildStairs(line: PLine, type: StairType): boolean {
  let rtn = false;

  const stairSize = type === StairType.Turbo16 ? 16 * 65536 : 8 * 65536;
  const speed = type === StairType.Turbo16 ? FLOORSPEED * 4 : FLOORSPEED / 4;

  for (const start of level.sectors) {
    if (start.tag !== line.tag) continue;
    if (start.specialData) continue;

    rtn = true;
    let sec = start;
    let height = (sec.floorHeight + stairSize) | 0;
    const texture = sec.floorPic;

    const makeStep = (s: PSector, dest: number): void => {
      const floor: FloorMove = {
        thinker: { removed: false, tick: null },
        type: FloorType.LowerFloor, // unused for stairs; only direction matters
        crush: false,
        sector: s,
        direction: 1,
        newSpecial: 0,
        texture: s.floorPic,
        floorDestHeight: dest,
        speed,
      };
      floor.thinker.tick = () => T_MoveFloor(floor);
      floor.thinker.save = { kind: 'floor', data: floor };
      s.specialData = floor;
      P_AddThinker(floor.thinker);
    };

    makeStep(sec, height);

    // Walk the staircase.
    let ok = true;
    while (ok) {
      ok = false;
      for (const li of sec.lineIndices) {
        const l = level.lines[li];
        if (!(l.flags & 4 /* ML_TWOSIDED */)) continue;
        // The current sector must be the FRONT of this line.
        if (l.frontSector !== sec) continue;
        const next = l.backSector;
        if (!next || next.floorPic !== texture) continue;

        height = (height + stairSize) | 0;
        if (next.specialData) continue; // already moving — skip, don't stop

        makeStep(next, height);
        sec = next;
        ok = true;
        break;
      }
    }
  }
  return rtn;
}

/**
 * EV_DoDonut: special 9 (e.g. E1M2 outdoor Chainsaw pillar). Lowers the tagged
 * central pillar (s1) while raising its surrounding ring (s2) to the outer
 * neighbour's (s3) floor height at FLOORSPEED/2, copying s3's floor flat and
 * clearing s2's sector special (removing nukage damage).
 */
export function EV_DoDonut(line: PLine): boolean {
  let rtn = false;

  for (const s1 of level.sectors) {
    if (s1.tag !== line.tag) continue;
    if (s1.specialData) continue; // already moving
    if (s1.lineIndices.length === 0) continue;

    rtn = true;
    const s2 = getNextSector(level.lines[s1.lineIndices[0]], s1);
    if (!s2) continue;

    for (const li of s2.lineIndices) {
      const l = level.lines[li];
      const s3 = getNextSector(l, s2);
      if (!s3 || s3 === s1) continue;

      // Spawn rising surrounding ring (e.g. nukage turning to solid floor).
      const rise: FloorMove = {
        thinker: { removed: false, tick: null },
        type: FloorType.DonutRaise,
        crush: false,
        sector: s2,
        direction: 1,
        newSpecial: 0,
        texture: s3.floorPic,
        floorDestHeight: s3.floorHeight,
        speed: FLOORSPEED / 2,
      };
      rise.thinker.tick = () => T_MoveFloor(rise);
      rise.thinker.save = { kind: 'floor', data: rise };
      s2.specialData = rise;
      P_AddThinker(rise.thinker);

      // Spawn lowering central pillar (donut-hole).
      const lower: FloorMove = {
        thinker: { removed: false, tick: null },
        type: FloorType.LowerFloor,
        crush: false,
        sector: s1,
        direction: -1,
        newSpecial: 0,
        texture: s1.floorPic,
        floorDestHeight: s3.floorHeight,
        speed: FLOORSPEED / 2,
      };
      lower.thinker.tick = () => T_MoveFloor(lower);
      lower.thinker.save = { kind: 'floor', data: lower };
      s1.specialData = lower;
      P_AddThinker(lower.thinker);
      break;
    }
  }
  return rtn;
}

/** Restore a saved moving-floor thinker into its sector and the thinker list. */
export function P_RestoreFloor(
  sector: PSector,
  fields: Omit<FloorMove, 'thinker' | 'sector'>,
): FloorMove {
  const floor: FloorMove = {
    thinker: { removed: false, tick: null },
    sector,
    ...fields,
  };
  floor.thinker.tick = () => T_MoveFloor(floor);
  floor.thinker.save = { kind: 'floor', data: floor };
  sector.specialData = floor;
  P_AddThinker(floor.thinker);
  return floor;
}
