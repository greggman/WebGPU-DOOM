// Switch textures (in the spirit of p_switch.c). A wall showing an "off" switch
// texture (SW1*) flips to its "on" pair (SW2*) when the player uses it, plays the
// switch sound at the line, and — if the line is repeatable — flips back after a
// second. It only renames a sidedef's texture and flags the geometry for a
// rebuild; it never draws P_Random, so demo playback stays bit-identical.

import { S_StartSound, type SoundOrigin } from './s_sound.js';
import type { PLine } from './p_local.js';
import type { SideDef } from './map.js';

const BUTTONTIME = 35; // one second at 35 Hz (vanilla BUTTONTIME = TICRATE)

export type SwitchSlotKey = 'topTexture' | 'midTexture' | 'bottomTexture';
const SLOTS: SwitchSlotKey[] = ['topTexture', 'midTexture', 'bottomTexture'];

interface Button {
  line?: PLine;
  side: SideDef;
  slot: SwitchSlotKey;
  restore: string;
  timer: number;
  x: number;
  y: number;
  soundOrg: SoundOrigin;
}

export interface SavedButton {
  sideIndex: number;
  slot: SwitchSlotKey;
  restore: string;
  timer: number;
  x: number;
  y: number;
}

let pairs = new Map<string, string>(); // SW1x <-> SW2x, both directions
let sideDefs: SideDef[] = [];
let buttons: Button[] = [];
let geoDirty = false;

/** Build the SW1<->SW2 pairs the WAD actually ships and reset per-level state.
 *  Called at level load with every wall texture name. */
export function P_InitSwitchList(names: Set<string>, sides: SideDef[]): void {
  pairs = new Map();
  for (const name of names) {
    if (!name.startsWith('SW1')) continue;
    const alt = 'SW2' + name.slice(3);
    if (names.has(alt)) { pairs.set(name, alt); pairs.set(alt, name); }
  }
  sideDefs = sides;
  buttons = [];
  geoDirty = false;
}

/** P_StartButton: schedule a repeatable switch to flip back, deduplicated per
 *  line so rapidly double-pressing an SR switch cannot stack timers and lock it
 *  in its SW2* texture. */
export function P_StartButton(
  line: PLine,
  side: SideDef,
  slot: SwitchSlotKey,
  restore: string,
  time: number,
  x: number,
  y: number,
): void {
  for (const b of buttons) {
    if (b.timer > 0 && b.line === line) return;
  }
  const soundOrg: SoundOrigin = line.frontSector?.soundOrg ?? {
    x: (line.v1x + line.v2x) >> 1,
    y: (line.v1y + line.v2y) >> 1,
  };
  buttons.push({ line, side, slot, restore, timer: time, x, y, soundOrg });
}

/** Flip whichever of the front side's textures is a switch. Repeatable lines get
 *  a timer to flip back. `special` is the ORIGINAL line special (the exit switch
 *  clicks with a distinct sound). Non-repeatable lines always have their special
 *  cleared (matching p_switch.c). No-op on non-switch wall textures. */
export function P_ChangeSwitchTexture(line: PLine, useAgain: boolean, special = line.special): void {
  if (!useAgain) line.special = 0;

  const side = sideDefs[line.sideNum[0]];
  if (!side) return;
  // Vanilla p_switch.c uses &line->frontsector->soundorg for stable origin identity.
  const soundOrg: SoundOrigin = line.frontSector?.soundOrg ?? {
    x: (line.v1x + line.v2x) >> 1,
    y: (line.v1y + line.v2y) >> 1,
  };
  const sound = special === 11 || special === 51 ? 'sfx_swtchx' : 'sfx_swtchn';
  for (const slot of SLOTS) {
    const alt = pairs.get(side[slot]);
    if (alt === undefined) continue;
    if (useAgain && buttons.some((b) => b.timer > 0 && b.line === line)) {
      S_StartSound(soundOrg, sound);
      return;
    }
    const was = side[slot];
    side[slot] = alt;
    geoDirty = true;
    S_StartSound(soundOrg, sound);
    if (useAgain) P_StartButton(line, side, slot, was, BUTTONTIME, soundOrg.x, soundOrg.y);
    return;
  }
}

/** Number of active repeatable-switch restore timers (for tests). */
export function P_ActiveButtonCount(): number {
  return buttons.length;
}

/** P_UpdateButtons: flip repeatable switches back to their "off" texture. */
export function P_UpdateButtons(): void {
  for (let i = buttons.length - 1; i >= 0; i--) {
    const b = buttons[i];
    if (--b.timer > 0) continue;
    b.side[b.slot] = b.restore;
    geoDirty = true;
    S_StartSound(b.soundOrg, 'sfx_swtchn');
    buttons.splice(i, 1);
  }
}

/** True once when a switch changed a texture and the geometry must be rebuilt. */
export function P_ConsumeGeoDirty(): boolean {
  const d = geoDirty;
  geoDirty = false;
  return d;
}

/** Snapshot active switch-revert timers for game saves. */
export function P_GetButtons(): SavedButton[] {
  const out: SavedButton[] = [];
  for (const b of buttons) {
    const sideIndex = sideDefs.indexOf(b.side);
    if (sideIndex >= 0) {
      out.push({ sideIndex, slot: b.slot, restore: b.restore, timer: b.timer, x: b.x, y: b.y });
    }
  }
  return out;
}

/** Restore switch-revert timers after P_InitSwitchList has bound sideDefs. */
export function P_RestoreButtons(saved: readonly SavedButton[]): void {
  buttons = [];
  geoDirty = false;
  for (const b of saved) {
    const side = sideDefs[b.sideIndex];
    if (!side || b.timer <= 0) continue;
    buttons.push({
      side, slot: b.slot, restore: b.restore, timer: b.timer | 0, x: b.x | 0, y: b.y | 0,
      soundOrg: { x: b.x | 0, y: b.y | 0 },
    });
  }
}
