// Light effects. Ported from linuxdoom-1.10/p_lights.c.
//
// P_SpawnSpecials scans every sector at level start and turns the light-type
// specials into thinkers. Several of them draw P_Random AT SPAWN to randomise
// their initial phase — so the RNG sequence depends on how many light sectors a
// map has and in what order they're scanned. That makes lights demo-critical
// even though they're purely visual.

import { P_Random } from './m_random.js';
import { P_AddThinker, type Thinker } from './p_tick.js';
import { getNextSector, P_FindMinSurroundingLight } from './p_sectors.js';
import { P_SpawnDoorCloseIn30, P_SpawnDoorRaiseIn5Mins } from './p_doors.js';
import type { PLine, PSector } from './p_local.js';
import type { PlaysimMap } from './p_setup.js';

/** p_spec.h. */
const STROBEBRIGHT = 5;
const FASTDARK = 15;
const SLOWDARK = 35;
const GLOWSPEED = 8;

let level: PlaysimMap;
export function P_SetLightLevel(l: PlaysimMap): void {
  level = l;
}

export interface LightFlash {
  sector: PSector;
  count: number;
  maxLight: number;
  minLight: number;
  maxTime: number;
  minTime: number;
}

/** T_LightFlash: random on/off flicker. */
function T_LightFlash(flash: LightFlash): void {
  if (--flash.count) return;

  if (flash.sector.lightLevel === flash.maxLight) {
    flash.sector.lightLevel = flash.minLight;
    flash.count = (P_Random() & flash.minTime) + 1;
  } else {
    flash.sector.lightLevel = flash.maxLight;
    flash.count = (P_Random() & flash.maxTime) + 1;
  }
}

function P_SpawnLightFlash(sector: PSector): void {
  sector.special = 0; // consumed; the thinker owns it now

  const flash: LightFlash = {
    sector,
    maxLight: sector.lightLevel,
    minLight: P_FindMinSurroundingLight(level, sector, sector.lightLevel),
    maxTime: 64,
    minTime: 7,
    count: 0,
  };
  flash.count = (P_Random() & flash.maxTime) + 1; // random initial phase
  const t: Thinker = { removed: false, tick: () => T_LightFlash(flash), save: { kind: 'lightFlash', data: flash } };
  P_AddThinker(t);
}

export interface Strobe {
  sector: PSector;
  count: number;
  minLight: number;
  maxLight: number;
  darkTime: number;
  brightTime: number;
}

/** T_StrobeFlash: regular on/off (the horror-movie flicker). */
function T_StrobeFlash(flash: Strobe): void {
  if (--flash.count) return;

  if (flash.sector.lightLevel === flash.minLight) {
    flash.sector.lightLevel = flash.maxLight;
    flash.count = flash.brightTime;
  } else {
    flash.sector.lightLevel = flash.minLight;
    flash.count = flash.darkTime;
  }
}

function P_SpawnStrobeFlash(sector: PSector, darkTime: number, inSync: boolean): void {
  const flash: Strobe = {
    sector,
    darkTime,
    brightTime: STROBEBRIGHT,
    maxLight: sector.lightLevel,
    minLight: P_FindMinSurroundingLight(level, sector, sector.lightLevel),
    count: 0,
  };
  if (flash.minLight === flash.maxLight) flash.minLight = 0;
  sector.special = 0;

  // inSync strobes all fire together (count 1); free ones get a random phase.
  flash.count = inSync ? 1 : (P_Random() & 7) + 1;

  const t: Thinker = { removed: false, tick: () => T_StrobeFlash(flash), save: { kind: 'strobe', data: flash } };
  P_AddThinker(t);
}

export interface Glow {
  sector: PSector;
  minLight: number;
  maxLight: number;
  direction: number;
}

/** T_Glow: smooth pulse between min and max. */
function T_Glow(g: Glow): void {
  if (g.direction === -1) {
    g.sector.lightLevel -= GLOWSPEED;
    if (g.sector.lightLevel <= g.minLight) {
      g.sector.lightLevel += GLOWSPEED;
      g.direction = 1;
    }
  } else {
    g.sector.lightLevel += GLOWSPEED;
    if (g.sector.lightLevel >= g.maxLight) {
      g.sector.lightLevel -= GLOWSPEED;
      g.direction = -1;
    }
  }
}

function P_SpawnGlowingLight(sector: PSector): void {
  const g: Glow = {
    sector,
    minLight: P_FindMinSurroundingLight(level, sector, sector.lightLevel),
    maxLight: sector.lightLevel,
    direction: -1,
  };
  sector.special = 0;
  const t: Thinker = { removed: false, tick: () => T_Glow(g), save: { kind: 'glow', data: g } };
  P_AddThinker(t);
}

export interface FireFlicker {
  sector: PSector;
  count: number;
  maxLight: number;
  minLight: number;
}

/** T_FireFlicker: torch flicker — a small random jitter around max. */
function T_FireFlicker(f: FireFlicker): void {
  if (--f.count) return;
  const amount = (P_Random() & 3) * 16;
  if (f.sector.lightLevel - amount < f.minLight) f.sector.lightLevel = f.minLight;
  else f.sector.lightLevel = f.maxLight - amount;
  f.count = 4;
}

function P_SpawnFireFlicker(sector: PSector): void {
  sector.special = 0;
  const f: FireFlicker = {
    sector,
    maxLight: sector.lightLevel,
    minLight: P_FindMinSurroundingLight(level, sector, sector.lightLevel) + 16,
    count: 4,
  };
  const t: Thinker = { removed: false, tick: () => T_FireFlicker(f), save: { kind: 'fireFlicker', data: f } };
  P_AddThinker(t);
}

/** EV_StartLightStrobing: linedef special 17 (W1 start slow strobe). */
export function EV_StartLightStrobing(line: PLine): void {
  for (const sector of level.sectors) {
    if (sector.tag !== line.tag) continue;
    if (sector.specialData) continue;
    P_SpawnStrobeFlash(sector, SLOWDARK, false);
  }
}

/** EV_TurnTagLightsOff: linedef special 104 (W1 dim tagged sectors to darkest neighbour). */
export function EV_TurnTagLightsOff(line: PLine): void {
  for (const sector of level.sectors) {
    if (sector.tag !== line.tag) continue;
    sector.lightLevel = P_FindMinSurroundingLight(level, sector, sector.lightLevel);
  }
}

export function P_RestoreLightFlash(sector: PSector, fields: Omit<LightFlash, 'sector'>): void {
  const flash: LightFlash = { sector, ...fields };
  P_AddThinker({ removed: false, tick: () => T_LightFlash(flash), save: { kind: 'lightFlash', data: flash } });
}

export function P_RestoreStrobe(sector: PSector, fields: Omit<Strobe, 'sector'>): void {
  const strobe: Strobe = { sector, ...fields };
  P_AddThinker({ removed: false, tick: () => T_StrobeFlash(strobe), save: { kind: 'strobe', data: strobe } });
}

export function P_RestoreGlow(sector: PSector, fields: Omit<Glow, 'sector'>): void {
  const glow: Glow = { sector, ...fields };
  P_AddThinker({ removed: false, tick: () => T_Glow(glow), save: { kind: 'glow', data: glow } });
}

export function P_RestoreFireFlicker(sector: PSector, fields: Omit<FireFlicker, 'sector'>): void {
  const flicker: FireFlicker = { sector, ...fields };
  P_AddThinker({ removed: false, tick: () => T_FireFlicker(flicker), save: { kind: 'fireFlicker', data: flicker } });
}

/**
 * EV_LightTurnOn: linedef specials 12/13/35/79/80/81/138/139.
 * `bright === 0` searches the tagged sector's neighbours for the brightest light
 * level (matching vanilla p_lights.c, where `bright` persists once found).
 */
export function EV_LightTurnOn(line: PLine, bright: number): void {
  for (const sector of level.sectors) {
    if (sector.tag !== line.tag) continue;
    if (bright === 0) {
      for (const li of sector.lineIndices) {
        const other = getNextSector(level.lines[li], sector);
        if (other && other.lightLevel > bright) bright = other.lightLevel;
      }
    }
    sector.lightLevel = bright;
  }
}

/**
 * P_SpawnSpecials: light-effect and timed-door sectors. Runs at level load, in
 * sector order. Sector special 9 (secret) is COUNTED here for the intermission.
 */
export function P_SpawnLightSpecials(): number {
  let totalSecret = 0;

  for (const sector of level.sectors) {
    switch (sector.special) {
      case 1:  P_SpawnLightFlash(sector); break;
      case 2:  P_SpawnStrobeFlash(sector, FASTDARK, false); break;
      case 3:  P_SpawnStrobeFlash(sector, SLOWDARK, false); break;
      case 4:  // strobe + slime: keep the special so the damage floor still works
        P_SpawnStrobeFlash(sector, FASTDARK, false);
        sector.special = 4;
        break;
      case 8:  P_SpawnGlowingLight(sector); break;
      case 9:  totalSecret++; break;
      case 10: P_SpawnDoorCloseIn30(sector); break;
      case 12: P_SpawnStrobeFlash(sector, SLOWDARK, true); break;
      case 13: P_SpawnStrobeFlash(sector, FASTDARK, true); break;
      case 14: P_SpawnDoorRaiseIn5Mins(sector); break;
      case 17: P_SpawnFireFlicker(sector); break;
      default: break;
    }
  }

  return totalSecret;
}
