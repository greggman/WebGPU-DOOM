// Line specials. Ported from linuxdoom-1.10/p_spec.c and p_switch.c.

import { EV_VerticalDoor, EV_DoDoor, EV_DoLockedDoor, DoorType } from './p_doors.js';
import { EV_DoFloor, EV_BuildStairs, EV_DoDonut, FloorType, StairType } from './p_floor.js';
import { EV_DoPlat, EV_StopPlat, PlatType } from './p_plats.js';
import { EV_DoCeiling, EV_CeilingCrushStop, CeilingType } from './p_ceilng.js';
import { EV_LightTurnOn, EV_TurnTagLightsOff, EV_StartLightStrobing } from './p_lights.js';
import { P_Random } from './m_random.js';
import { P_ChangeSwitchTexture } from './p_switch.js';
import type { PLine, PMobj, PPlayer } from './p_local.js';
import type { SideDef } from './map.js';

export interface SpecEnv {
  /** g_game.c G_ExitLevel / G_SecretExitLevel. */
  exitLevel?: (secret: boolean) => void;
  /** p_telept.c EV_Teleport. */
  teleport?: (line: PLine, side: number, thing: PMobj) => boolean;
  /** p_inter.c P_DamageMobj — the slime floors need it. */
  damageMobj?: (target: PMobj, inflictor: PMobj | null, source: PMobj | null, damage: number) => void;
}
let env: SpecEnv = {};
export function P_SetSpecEnv(e: SpecEnv): void {
  env = e;
}

// Scrolling walls (p_spec.c linespeciallist[], linedef special 48: Scroll
// Texture Left). Mutates only renderer-side SideDef.textureOffset (+1 px/tic
// at 35Hz) and never touches P_Random or playsim state, so demos stay exact.
let scrollSides: SideDef[] = [];
let scrollDirty = false;

/** p_spec.c P_SpawnSpecials (line specials portion): collect special-48 lines. */
export function P_SpawnLineSpecials(lines: readonly PLine[], sideDefs: readonly SideDef[]): void {
  scrollSides = [];
  scrollDirty = false;
  for (const line of lines) {
    if (line.special !== 48) continue;
    const side = sideDefs[line.sideNum[0]];
    if (side) scrollSides.push(side);
  }
}

/** p_spec.c P_UpdateSpecials (line specials portion): scroll walls 1px/tic left. */
export function P_UpdateLineSpecials(): void {
  if (scrollSides.length === 0) return;
  for (const side of scrollSides) {
    side.textureOffset += 1;
  }
  scrollDirty = true;
}

/** True once when any scrolling wall advanced and geometry must be rebuilt. */
export function P_ConsumeScrollDirty(): boolean {
  const d = scrollDirty;
  scrollDirty = false;
  return d;
}

/**
 * P_PlayerInSpecialSector: damage floors, secrets, and E1M8's finale.
 *
 * `!(leveltime & 0x1f)` means damage lands every 32 tics — just under once a
 * second. That's why you can dash across nukage unhurt if you time it.
 */
export function P_PlayerInSpecialSector(player: PPlayer, levelTime: number): void {
  const mo = player.mo!;
  const sector = mo.sector;
  if (!sector) return;

  // Only hurts when you're actually standing on the floor, not falling to it.
  if (mo.z !== sector.floorHeight) return;

  switch (sector.special) {
    case 5: // hellslime
      if (!player.powers[3 /* pw_ironfeet */] && !(levelTime & 0x1f)) {
        env.damageMobj?.(mo, null, null, 10);
      }
      break;

    case 7: // nukage — 81 sectors across E1, the most common by far
      if (!player.powers[3] && !(levelTime & 0x1f)) {
        env.damageMobj?.(mo, null, null, 5);
      }
      break;

    case 16: // super hellslime
    case 4:  // strobe hurt
      // A radsuit only MOSTLY protects here: P_Random()<5 leaks through, so
      // the worst slime hurts ~2% of the time even suited. Note the draw only
      // happens when you HAVE the suit — short-circuit order matters.
      if (!player.powers[3] || P_Random() < 5) {
        if (!(levelTime & 0x1f)) env.damageMobj?.(mo, null, null, 20);
      }
      break;

    case 9: // secret
      player.secretCount++;
      sector.special = 0; // once only
      break;

    case 11: // E1M8's finale: strips god mode, drains to <=10 HP, and exits the episode
      player.cheatGod = false;
      if (!(levelTime & 0x1f)) env.damageMobj?.(mo, null, null, 20);
      if (player.health <= 10) env.exitLevel?.(false);
      break;

    default:
      // Vanilla I_Errors on an unknown special. Lights use the same field and
      // are handled elsewhere, so ignore rather than die.
      break;
  }
}

/**
 * P_ShootSpecialLine: a hitscan crossed or hit a shootable trigger line
 * (p_switch.c). Monsters can only activate special 46 (GR Door Open Stay).
 */
export function P_ShootSpecialLine(thing: PMobj, line: PLine): void {
  if (!thing.player && line.special !== 46) return;

  const orig = line.special;
  switch (line.special) {
    case 24: // G1 Floor Raise
      if (EV_DoFloor(line, FloorType.RaiseFloor)) P_ChangeSwitchTexture(line, false, orig);
      break;

    case 46: // GR Door Open Stay (e.g. E1M2 secret door #572)
      if (EV_DoDoor(line, DoorType.Open)) P_ChangeSwitchTexture(line, true, orig);
      break;

    case 47: // G1 Plat RaiseToNearestAndChange
      if (EV_DoPlat(line, PlatType.RaiseToNearestAndChange, 0)) P_ChangeSwitchTexture(line, false, orig);
      break;
  }
}

/**
 * P_UseSpecialLine: the player (or monster) pressed use against `line`.
 *
 * Vanilla's switch is one giant table of magic numbers, and they're magic in
 * the WADs too — a mapper types 1 for "door". Keeping the raw numbers (rather
 * than inventing an enum) is what makes this checkable against the source.
 */
export function P_UseSpecialLine(thing: PMobj, line: PLine, side: number): boolean {
  // Back-side activation is rejected in vanilla p_switch.c (all real use
  // specials, including manual doors and switches, activate from side 0 only).
  if (side) return false;

  const orig = line.special; // captured before a once-only case zeroes it
  // Monsters can only open a few door types.
  if (!thing.player) {
    // ML_SECRET is 0x20 (32), NOT 4 — 4 is ML_TWOSIDED, which EVERY door has, so
    // the wrong constant made monsters unable to open any door (they'd reroute,
    // desyncing demos and never following you through doorways).
    if (line.flags & 32 /* ML_SECRET */) return false;
    switch (line.special) {
      case 1:  // manual door raise
      case 32: // blue
      case 33: // red
      case 34: // yellow
        break;
      default:
        return false;
    }
  }

  switch (line.special) {
    // --- manual doors (no tag: the line's own back sector; no switch texture) ---
    case 1:   // DR Door raise
    case 26:  // DR Blue lock
    case 27:  // DR Yellow lock
    case 28:  // DR Red lock
    case 31:  // D1 Door open stay
    case 32:  // D1 Blue lock
    case 33:  // D1 Red lock
    case 34:  // D1 Yellow lock
    case 117: // DR Blazing raise
    case 118: // D1 Blazing open
      EV_VerticalDoor(line, thing);
      return true;

    // --- S1 switches (once only: flip texture & clear special only on success) ---
    case 7: // S1 Stairs Build 8 (E1M8 line #233!)
      if (EV_BuildStairs(line, StairType.Build8)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 9: // S1 Donut (E1M2 Chainsaw pillar line #604!)
      if (EV_DoDonut(line)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 11: // S1 Exit level
      P_ChangeSwitchTexture(line, false, orig);
      env.exitLevel?.(false);
      return true;
    case 14: // S1 Raise floor 32 and change
      if (EV_DoPlat(line, PlatType.RaiseAndChange, 32)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 15: // S1 Raise floor 24 and change
      if (EV_DoPlat(line, PlatType.RaiseAndChange, 24)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 18: // S1 Floor raise to next
      if (EV_DoFloor(line, FloorType.RaiseFloorToNearest)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 20: // S1 Floor raise to nearest and change
      if (EV_DoPlat(line, PlatType.RaiseToNearestAndChange, 0)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 21: // S1 Lift
      if (EV_DoPlat(line, PlatType.DownWaitUpStay, 0)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 23: // S1 Floor lower to lowest
      if (EV_DoFloor(line, FloorType.LowerFloorToLowest)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 29: // S1 Door raise
      if (EV_DoDoor(line, DoorType.Normal)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 41: // S1 Lower ceiling to floor
      if (EV_DoCeiling(line, CeilingType.LowerToFloor)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 49: // S1 Ceiling crush and raise
      if (EV_DoCeiling(line, CeilingType.CrushAndRaise)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 50: // S1 Door close
      if (EV_DoDoor(line, DoorType.Close)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 51: // S1 Secret exit
      P_ChangeSwitchTexture(line, false, orig);
      env.exitLevel?.(true);
      return true;
    case 55: // S1 Floor raise crush
      if (EV_DoFloor(line, FloorType.RaiseFloorCrush)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 71: // S1 Turbo lower
      if (EV_DoFloor(line, FloorType.TurboLower)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 101: // S1 Floor raise
      if (EV_DoFloor(line, FloorType.RaiseFloor)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 102: // S1 Floor lower
      if (EV_DoFloor(line, FloorType.LowerFloor)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 103: // S1 Door open stay
      if (EV_DoDoor(line, DoorType.Open)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 111: // S1 Blazing door raise
      if (EV_DoDoor(line, DoorType.BlazeRaise)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 112: // S1 Blazing door open
      if (EV_DoDoor(line, DoorType.BlazeOpen)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 113: // S1 Blazing door close
      if (EV_DoDoor(line, DoorType.BlazeClose)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 122: // S1 Blazing lift
      if (EV_DoPlat(line, PlatType.BlazeDWUS, 0)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 127: // S1 Stairs Turbo 16
      if (EV_BuildStairs(line, StairType.Turbo16)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 131: // S1 Floor raise turbo
      if (EV_DoFloor(line, FloorType.RaiseFloorTurbo)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 133: // S1 Blazing locked door open (blue)
    case 135: // S1 Blazing locked door open (red)
    case 137: // S1 Blazing locked door open (yellow)
      if (EV_DoLockedDoor(line, DoorType.BlazeOpen, thing)) P_ChangeSwitchTexture(line, false, orig);
      return true;
    case 140: // S1 Floor raise 512
      if (EV_DoFloor(line, FloorType.RaiseFloor512)) P_ChangeSwitchTexture(line, false, orig);
      return true;

    // --- SR switches (repeatable: flip texture & start timer only on success) ---
    case 42: // SR Door close
      if (EV_DoDoor(line, DoorType.Close)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 43: // SR Lower ceiling to floor
      if (EV_DoCeiling(line, CeilingType.LowerToFloor)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 45: // SR Floor lower
      if (EV_DoFloor(line, FloorType.LowerFloor)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 60: // SR Floor lower to lowest
      if (EV_DoFloor(line, FloorType.LowerFloorToLowest)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 61: // SR Door open
      if (EV_DoDoor(line, DoorType.Open)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 62: // SR Lift
      if (EV_DoPlat(line, PlatType.DownWaitUpStay, 1)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 63: // SR Door raise
      if (EV_DoDoor(line, DoorType.Normal)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 64: // SR Floor raise
      if (EV_DoFloor(line, FloorType.RaiseFloor)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 65: // SR Floor raise crush
      if (EV_DoFloor(line, FloorType.RaiseFloorCrush)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 66: // SR Raise floor 24 and change
      if (EV_DoPlat(line, PlatType.RaiseAndChange, 24)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 67: // SR Raise floor 32 and change
      if (EV_DoPlat(line, PlatType.RaiseAndChange, 32)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 68: // SR Raise floor to nearest and change
      if (EV_DoPlat(line, PlatType.RaiseToNearestAndChange, 0)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 69: // SR Floor raise to nearest
      if (EV_DoFloor(line, FloorType.RaiseFloorToNearest)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 70: // SR Turbo lower
      if (EV_DoFloor(line, FloorType.TurboLower)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 99:  // SR Blazing locked door open (blue)
    case 134: // SR Blazing locked door open (red)
    case 136: // SR Blazing locked door open (yellow)
      if (EV_DoLockedDoor(line, DoorType.BlazeOpen, thing)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 114: // SR Blazing door raise
      if (EV_DoDoor(line, DoorType.BlazeRaise)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 115: // SR Blazing door open
      if (EV_DoDoor(line, DoorType.BlazeOpen)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 116: // SR Blazing door close
      if (EV_DoDoor(line, DoorType.BlazeClose)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 123: // SR Blazing lift
      if (EV_DoPlat(line, PlatType.BlazeDWUS, 0)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 132: // SR Floor raise turbo
      if (EV_DoFloor(line, FloorType.RaiseFloorTurbo)) P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 138: // SR Light turn on 255
      EV_LightTurnOn(line, 255);
      P_ChangeSwitchTexture(line, true, orig);
      return true;
    case 139: // SR Light turn off 35
      EV_LightTurnOn(line, 35);
      P_ChangeSwitchTexture(line, true, orig);
      return true;

    default:
      return false;
  }
}

/** P_CrossSpecialLine: a mobj walked over a trigger line. */
export function P_CrossSpecialLine(line: PLine, side: number, thing: PMobj): boolean {
  // Monsters can only trigger a few types — otherwise they'd open every door
  // and ride every lift in the level on their own.
  if (!thing.player) {
    if (thing.flags & 0x10000 /* MF_MISSILE */) return false;
    switch (line.special) {
      case 39:  // TELEPORT TRIGGER
      case 97:  // TELEPORT RETRIGGER
      case 125: // TELEPORT MONSTERONLY TRIGGER
      case 126: // TELEPORT MONSTERONLY RETRIGGER
      case 4:   // RAISE DOOR
      case 10:  // PLAT DOWN-WAIT-UP-STAY TRIGGER
      case 88:  // PLAT DOWN-WAIT-UP-STAY RETRIGGER
        break;
      default:
        return false;
    }
  }

  switch (line.special) {
    // --- W1: once only ---
    case 2:  if (EV_DoDoor(line, DoorType.Open)) line.special = 0; return true;
    case 3:  if (EV_DoDoor(line, DoorType.Close)) line.special = 0; return true;
    case 4:  if (EV_DoDoor(line, DoorType.Normal)) line.special = 0; return true;
    case 16: if (EV_DoDoor(line, DoorType.Close30ThenOpen)) line.special = 0; return true;
    case 108: if (EV_DoDoor(line, DoorType.BlazeRaise)) line.special = 0; return true;
    case 109: if (EV_DoDoor(line, DoorType.BlazeOpen)) line.special = 0; return true;
    case 110: if (EV_DoDoor(line, DoorType.BlazeClose)) line.special = 0; return true;

    case 5:  if (EV_DoFloor(line, FloorType.RaiseFloor)) line.special = 0; return true;
    case 8:  if (EV_BuildStairs(line, StairType.Build8)) line.special = 0; return true;
    case 19: if (EV_DoFloor(line, FloorType.LowerFloor)) line.special = 0; return true;
    case 22: if (EV_DoPlat(line, PlatType.RaiseToNearestAndChange, 0)) line.special = 0; return true;
    case 30: if (EV_DoFloor(line, FloorType.RaiseToTexture)) line.special = 0; return true;
    case 36: if (EV_DoFloor(line, FloorType.TurboLower)) line.special = 0; return true;
    case 37: if (EV_DoFloor(line, FloorType.LowerAndChange)) line.special = 0; return true;
    case 38: if (EV_DoFloor(line, FloorType.LowerFloorToLowest)) line.special = 0; return true;
    case 56: if (EV_DoFloor(line, FloorType.RaiseFloorCrush)) line.special = 0; return true;
    case 58: if (EV_DoFloor(line, FloorType.RaiseFloor24)) line.special = 0; return true;
    case 59: if (EV_DoFloor(line, FloorType.RaiseFloor24AndChange)) line.special = 0; return true;
    case 100: if (EV_BuildStairs(line, StairType.Turbo16)) line.special = 0; return true;
    case 119: if (EV_DoFloor(line, FloorType.RaiseFloorToNearest)) line.special = 0; return true;
    case 130: if (EV_DoFloor(line, FloorType.RaiseFloorTurbo)) line.special = 0; return true;

    case 10: if (EV_DoPlat(line, PlatType.DownWaitUpStay, 0)) line.special = 0; return true;
    case 53: EV_DoPlat(line, PlatType.PerpetualRaise, 0); line.special = 0; return true;
    case 54: EV_StopPlat(line); line.special = 0; return true;
    case 121: if (EV_DoPlat(line, PlatType.BlazeDWUS, 0)) line.special = 0; return true;

    case 6:  if (EV_DoCeiling(line, CeilingType.FastCrushAndRaise)) line.special = 0; return true;
    case 25: if (EV_DoCeiling(line, CeilingType.CrushAndRaise)) line.special = 0; return true;
    case 40:
      EV_DoCeiling(line, CeilingType.RaiseToHighest);
      EV_DoFloor(line, FloorType.LowerFloorToLowest);
      line.special = 0;
      return true;
    case 44: if (EV_DoCeiling(line, CeilingType.LowerAndCrush)) line.special = 0; return true;
    case 57: if (EV_CeilingCrushStop(line)) line.special = 0; return true;
    case 141: EV_DoCeiling(line, CeilingType.SilentCrushAndRaise); line.special = 0; return true;

    case 12: EV_LightTurnOn(line, 0); line.special = 0; return true;
    case 13: EV_LightTurnOn(line, 255); line.special = 0; return true;
    case 17: EV_StartLightStrobing(line); line.special = 0; return true;
    case 35: EV_LightTurnOn(line, 35); line.special = 0; return true;
    case 104: EV_TurnTagLightsOff(line); line.special = 0; return true;

    case 39: // W1 Teleport
      if (env.teleport?.(line, side, thing)) line.special = 0;
      return true;
    case 125: // W1 Teleport (monster only)
      if (!thing.player && env.teleport?.(line, side, thing)) line.special = 0;
      return true;

    case 52: // W1 Exit — the classic end-of-level line.
      env.exitLevel?.(false);
      return true;
    case 124: // W1 Secret exit
      env.exitLevel?.(true);
      return true;

    // --- WR: repeatable ---
    case 72: EV_DoCeiling(line, CeilingType.LowerAndCrush); return true;
    case 73: EV_DoCeiling(line, CeilingType.CrushAndRaise); return true;
    case 74: EV_CeilingCrushStop(line); return true;
    case 75: EV_DoDoor(line, DoorType.Close); return true;
    case 76: EV_DoDoor(line, DoorType.Close30ThenOpen); return true;
    case 77: EV_DoCeiling(line, CeilingType.FastCrushAndRaise); return true;
    case 79: EV_LightTurnOn(line, 35); return true;
    case 80: EV_LightTurnOn(line, 0); return true;
    case 81: EV_LightTurnOn(line, 255); return true;
    case 82: EV_DoFloor(line, FloorType.LowerFloorToLowest); return true;
    case 83: EV_DoFloor(line, FloorType.LowerFloor); return true;
    case 84: EV_DoFloor(line, FloorType.LowerAndChange); return true;
    case 86: EV_DoDoor(line, DoorType.Open); return true;
    case 87: EV_DoPlat(line, PlatType.PerpetualRaise, 0); return true;
    case 88: EV_DoPlat(line, PlatType.DownWaitUpStay, 0); return true;
    case 89: EV_StopPlat(line); return true;
    case 90: EV_DoDoor(line, DoorType.Normal); return true;
    case 91: EV_DoFloor(line, FloorType.RaiseFloor); return true;
    case 92: EV_DoFloor(line, FloorType.RaiseFloor24); return true;
    case 93: EV_DoFloor(line, FloorType.RaiseFloor24AndChange); return true;
    case 94: EV_DoFloor(line, FloorType.RaiseFloorCrush); return true;
    case 95: EV_DoPlat(line, PlatType.RaiseToNearestAndChange, 0); return true;
    case 96: EV_DoFloor(line, FloorType.RaiseToTexture); return true;
    case 97: // WR Teleport
      env.teleport?.(line, side, thing);
      return true;
    case 98: EV_DoFloor(line, FloorType.TurboLower); return true;
    case 105: EV_DoDoor(line, DoorType.BlazeRaise); return true;
    case 106: EV_DoDoor(line, DoorType.BlazeOpen); return true;
    case 107: EV_DoDoor(line, DoorType.BlazeClose); return true;
    case 120: EV_DoPlat(line, PlatType.BlazeDWUS, 0); return true;
    case 126: // WR Teleport (monster only)
      if (!thing.player) env.teleport?.(line, side, thing);
      return true;
    case 128: EV_DoFloor(line, FloorType.RaiseFloorToNearest); return true;
    case 129: EV_DoFloor(line, FloorType.RaiseFloorTurbo); return true;

    default:
      return false;
  }
}
