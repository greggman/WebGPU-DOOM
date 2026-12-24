// The status bar. Ported from linuxdoom-1.10/st_stuff.c.
//
// Positions are the vanilla #defines. The bar is a 320x32 STBAR patch at the
// bottom of the 200-tall virtual screen, with number widgets, the animated
// Doomguy face state machine, the yellow/grey arms panel, and key icons drawn
// over it.

import { weaponInfo, states, sprNames, AM } from './info.js';
import type { PPlayer } from './p_local.js';
import type { Quad } from './hud2d.js';
import { SID_HUDNUM } from './spriteid.js';
import type { IndexedImage } from './patch.js';
import { R_PointToAngle2, ANG45, ANG180 } from './r_point.js';
import { M_Random } from './m_random.js';
import { computeStatusBarSidePanels } from './view.js';
import { STBAR_SIDE_NAME, STBAR_SIDE_WIDTH, STBAR_SIDE_HEIGHT } from './stbar_side.js';

/** hu_stuff.c: the HUD font is STCFN033 ('!') .. STCFN095 ('_'). */
export function fontLumps(): string[] {
  const out: string[] = [];
  for (let c = 33; c <= 95; c++) out.push(`STCFN${String(c).padStart(3, '0')}`);
  return out;
}

/**
 * Lay out a string as HUD quads. hu_stuff.c: lowercase maps to uppercase, space
 * advances by 4, every other glyph advances by its own width. `patchOf` gives
 * the widths (from the HUD atlas).
 */
export function drawText(
  patchOf: Map<string, IndexedImage>, text: string, x: number, y: number,
): Quad[] {
  const quads: Quad[] = [];
  let cx = x;
  for (const ch of text.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c === 32) { cx += 4; continue; }
    if (c < 33 || c > 95) { cx += 4; continue; }
    const name = `STCFN${String(c).padStart(3, '0')}`;
    const img = patchOf.get(name);
    if (img) { quads.push({ name, x: cx, y }); cx += img.width; }
    else cx += 4;
  }
  return quads;
}

/** Measure a string's pixel width in DOOM's HUD font (hu_stuff.c / m_menu.c M_StringWidth). */
export function textWidth(
  patchOf: Map<string, IndexedImage> | undefined, text: string,
): number {
  let w = 0;
  for (const ch of text.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c === 32 || c < 33 || c > 95) { w += 4; continue; }
    const img = patchOf?.get(`STCFN${String(c).padStart(3, '0')}`);
    w += img ? img.width : 8;
  }
  return w;
}

/**
 * Every weapon/flash sprite frame the player can show — the lumps the on-screen
 * gun is drawn from. Walk each weapon's up/down/ready/attack/flash state chains;
 * weapon sprites are always rotation 0 (`<name><frame>0`).
 */
export function weaponSpriteLumps(): string[] {
  const out = new Set<string>();
  const walk = (start: number): void => {
    let s = start;
    for (let g = 0; g < 64; g++) {
      if (s === 0) return;
      const st = states[s];
      out.add(`${sprNames[st.sprite]}${String.fromCharCode(65 + st.frame)}0`);
      s = st.nextState;
    }
  };
  for (const w of weaponInfo) {
    walk(w.upState); walk(w.downState); walk(w.readyState);
    walk(w.atkState); walk(w.flashState);
    // Chaingun (S_CHAINFLASH1/2) and Plasma (S_PLASMAFLASH1/2) index flashState + 1
    // directly while FLASH1 jumps straight to S_LIGHTDONE.
    if (w.flashState && states[w.flashState + 1]?.sprite === states[w.flashState].sprite) {
      walk(w.flashState + 1);
    }
  }
  return [...out];
}

/** The lump name for a psprite's current state, or null for S_NULL. */
export function pspriteLump(stateNum: number): string | null {
  if (stateNum === 0) return null;
  const st = states[stateNum];
  return `${sprNames[st.sprite]}${String.fromCharCode(65 + st.frame)}0`;
}

// --- vanilla st_stuff.c mugshot constants ----------------------------------

const TICRATE = 35;

export const ST_NUMPAINFACES = 5;
export const ST_NUMSTRAIGHTFACES = 3;
export const ST_NUMTURNFACES = 2;
export const ST_NUMSPECIALFACES = 3;
export const ST_FACESTRIDE = ST_NUMSTRAIGHTFACES + ST_NUMTURNFACES + ST_NUMSPECIALFACES; // 8

export const ST_TURNOFFSET = ST_NUMSTRAIGHTFACES;            // 3: STFTR{p}0 (turn right), +1: STFTL{p}0 (turn left)
export const ST_OUCHOFFSET = ST_TURNOFFSET + ST_NUMTURNFACES; // 5: STFOUCH{p}
export const ST_EVILGRINOFFSET = ST_OUCHOFFSET + 1;           // 6: STFEVL{p}
export const ST_RAMPAGEOFFSET = ST_EVILGRINOFFSET + 1;        // 7: STFKILL{p}
export const ST_GODFACE = ST_NUMPAINFACES * ST_FACESTRIDE;    // 40: STFGOD0
export const ST_DEADFACE = ST_GODFACE + 1;                    // 41: STFDEAD0

export const ST_EVILGRINCOUNT = 2 * TICRATE;                  // 70 tics
export const ST_STRAIGHTFACECOUNT = Math.floor(TICRATE / 2);  // 17 tics
export const ST_TURNCOUNT = 1 * TICRATE;                      // 35 tics
export const ST_OUCHCOUNT = 1 * TICRATE;                      // 35 tics
export const ST_RAMPAGEDELAY = 2 * TICRATE;                   // 70 tics
export const ST_MUCHPAIN = 20;

/** All 42 face lumps in vanilla ST_loadGraphics index order. */
const FACE_LUMPS: readonly string[] = (() => {
  const out: string[] = [];
  for (let i = 0; i < ST_NUMPAINFACES; i++) {
    for (let j = 0; j < ST_NUMSTRAIGHTFACES; j++) out.push(`STFST${i}${j}`);
    out.push(`STFTR${i}0`, `STFTL${i}0`, `STFOUCH${i}`, `STFEVL${i}`, `STFKILL${i}`);
  }
  out.push('STFGOD0', 'STFDEAD0');
  return out;
})();

/** Every lump the status bar needs — handed to createHud2D. */
export function statusBarLumps(): string[] {
  const l = ['STBAR', 'STARMS', 'STTPRCNT', 'STTMINUS', 'STFB0', 'STFDEAD0', 'STFGOD0'];
  for (let i = 0; i < 10; i++) { l.push(`STTNUM${i}`, `STYSNUM${i}`); }
  for (let i = 2; i <= 7; i++) l.push(`STGNUM${i}`);        // arms weapon numbers (grey unowned)
  for (let i = 0; i < 6; i++) l.push(`STKEYS${i}`);         // keycards (0..2) + skulls (3..5)
  // Faces: 5 pain levels x (3 straight + turn R/L + ouch + evil + kill).
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 3; j++) l.push(`STFST${i}${j}`);
    l.push(`STFTR${i}0`, `STFTL${i}0`, `STFOUCH${i}`, `STFEVL${i}`, `STFKILL${i}`);
  }
  return l;
}

const ST_Y = 168; // top of the bar in virtual space (200 - 32)

/**
 * Vanilla ST_calcPainOffset pain tier (0..4).
 * Health buckets: 80..100+ -> 0, 60..79 -> 1, 40..59 -> 2, 20..39 -> 3, 0..19 -> 4.
 */
export function calcPainLevel(health: number): number {
  const clamped = Math.max(0, Math.min(Math.trunc(health), 100));
  return Math.min(ST_NUMPAINFACES - 1, Math.floor(((100 - clamped) * ST_NUMPAINFACES) / 101));
}

function calcPainOffset(health: number): number {
  return calcPainLevel(health) * ST_FACESTRIDE;
}

/** Draw a right-justified number: units first, moving left (st_lib.c STlib_drawNum). */
function drawNum(quads: Quad[], value: number, rightX: number, y: number,
                 prefix: string, digitWidth: number): void {
  // Health/ammo of 0 still shows "0".
  const n = Math.trunc(value);
  const neg = n < 0;
  let v = Math.abs(n);
  let x = rightX;
  do {
    quads.push({ name: `${prefix}${v % 10}`, x: x - digitWidth, y, sid: SID_HUDNUM });
    x -= digitWidth;
    v = Math.floor(v / 10);
  } while (v > 0);
  if (neg && prefix === 'STTNUM') {
    quads.push({ name: 'STTMINUS', x: x - 8, y, sid: SID_HUDNUM });
  }
}

/** Static fallback face when buildStatusBar() is called without a StatusBar state machine. */
function staticFaceLump(player: PPlayer): string {
  if (player.health <= 0) return 'STFDEAD0';
  if (player.cheatGod || player.powers[0 /* pw_invulnerability */] > 0) return 'STFGOD0';
  return `STFST${calcPainLevel(player.health)}1`;
}

export interface StatusBarOptions {
  /**
   * Display-only random byte generator (0..255) for idle glances.
   * Defaults to M_Random() (vanilla st_stuff.c) — NEVER P_Random(), so demo
   * sync is untouched.
   */
  random?: () => number;
}

export interface StatusBar {
  /** Reset mugshot state for a newly loaded level or respawn (ST_Start / ST_initData). */
  reset(player?: PPlayer): void;
  /** Advance the status bar face widget by one 35Hz tic (ST_Ticker / ST_updateFaceWidget). */
  tick(player: PPlayer): void;
  /** Current Doomguy mugshot lump name. */
  faceLump(): string;
  /** Build the status bar quad list using the live mugshot state. */
  build(player: PPlayer, hudScaleX?: number): Quad[];
}

/**
 * Stateful status bar controller porting vanilla ST_updateFaceWidget().
 * Ticked at 35Hz right after P_Ticker(); draws zero P_Random() values.
 */
export function createStatusBar(opts: StatusBarOptions = {}): StatusBar {
  const nextRand = opts.random ?? M_Random;

  let faceIndex = 1; // STFST01 (forward straight look)
  let faceCount = 0;
  let priority = 0;
  let lastAttackDown = -1;
  let oldHealth = 100;
  let oldWeaponsOwned: boolean[] = Array.from({ length: 9 }, (_, i) => i === 0 || i === 1);

  function reset(player?: PPlayer): void {
    faceCount = 0;
    priority = 0;
    lastAttackDown = -1;
    if (player) {
      oldHealth = player.health;
      oldWeaponsOwned = player.weaponOwned.map(Boolean);
      if (player.health <= 0) faceIndex = ST_DEADFACE;
      else if (player.cheatGod || player.powers[0 /* pw_invulnerability */] > 0) faceIndex = ST_GODFACE;
      else faceIndex = calcPainOffset(player.health) + 1;
    } else {
      oldHealth = 100;
      oldWeaponsOwned = Array.from({ length: 9 }, (_, i) => i === 0 || i === 1);
      faceIndex = 1;
    }
  }

  function tick(player: PPlayer): void {
    // Vanilla ST_Ticker draws st_randomnumber = M_Random() once per tic.
    const randomNumber = nextRand();

    // Priority hierarchy (st_stuff.c ST_updateFaceWidget):
    //   dead (9) > evil grin / heavy ouch (8) > hurt turn (7) > self hurt (6)
    //   > rampage (5) > god/invulnerability (4) > idle glances (0).

    if (priority < 10) {
      // Dead
      if (player.health <= 0) {
        priority = 9;
        faceIndex = ST_DEADFACE;
        faceCount = 1;
      }
    }

    if (priority < 9) {
      // Picking up a bonus — evil grin if a new weapon was just acquired.
      if (player.bonusCount > 0) {
        let doEvilGrin = false;
        for (let i = 0; i < player.weaponOwned.length; i++) {
          const owned = Boolean(player.weaponOwned[i]);
          if (Boolean(oldWeaponsOwned[i]) !== owned) {
            doEvilGrin = true;
            oldWeaponsOwned[i] = owned;
          }
        }
        if (doEvilGrin) {
          priority = 8;
          faceCount = ST_EVILGRINCOUNT;
          faceIndex = calcPainOffset(player.health) + ST_EVILGRINOFFSET;
        }
      }
    }

    if (priority < 8) {
      // Attacked by an external mobj.
      if (player.damageCount > 0 && player.attacker && player.mo && player.attacker !== player.mo) {
        if (oldHealth - player.health > ST_MUCHPAIN) {
          // Heavy hit (>20 HP): show Ouch face. Priority 8 prevents the next
          // decaying damageCount tic from immediately overwriting STFOUCH.
          priority = 8;
          faceCount = ST_OUCHCOUNT;
          faceIndex = calcPainOffset(player.health) + ST_OUCHOFFSET;
        } else {
          priority = 7;
          const badGuyAngle = R_PointToAngle2(
            player.mo.x, player.mo.y,
            player.attacker.x, player.attacker.y,
          );
          const playerAngle = player.mo.angle >>> 0;
          // Unsigned CCW delta from player's facing to attacker (0..2^32-1):
          //   0..ANG180 -> attacker is to player's left; >ANG180 -> player's right.
          const delta = (badGuyAngle - playerAngle) >>> 0;
          const absDiff = delta > ANG180 ? ((-delta) >>> 0) : delta;

          faceCount = ST_TURNCOUNT;
          faceIndex = calcPainOffset(player.health);
          if (absDiff < ANG45) {
            // Head-on (within ±45° of straight ahead).
            faceIndex += ST_RAMPAGEOFFSET;
          } else if (delta > ANG180) {
            // Attacker to the right -> turn head right (STFTR).
            faceIndex += ST_TURNOFFSET;
          } else {
            // Attacker to the left -> turn head left (STFTL).
            faceIndex += ST_TURNOFFSET + 1;
          }
        }
      }
    }

    if (priority < 7) {
      // Self-inflicted, floor/nukage, or crusher damage (no external attacker).
      if (player.damageCount > 0) {
        if (oldHealth - player.health > ST_MUCHPAIN) {
          priority = 7;
          faceCount = ST_OUCHCOUNT;
          faceIndex = calcPainOffset(player.health) + ST_OUCHOFFSET;
        } else {
          priority = 6;
          faceCount = ST_TURNCOUNT;
          faceIndex = calcPainOffset(player.health) + ST_RAMPAGEOFFSET;
        }
      }
    }

    if (priority < 6) {
      // Rapid firing / sustained attack -> rampage face after ST_RAMPAGEDELAY tics.
      if (player.attackDown) {
        if (lastAttackDown === -1) {
          lastAttackDown = ST_RAMPAGEDELAY;
        } else if (--lastAttackDown === 0) {
          priority = 5;
          faceIndex = calcPainOffset(player.health) + ST_RAMPAGEOFFSET;
          faceCount = 1;
          lastAttackDown = 1;
        }
      } else {
        lastAttackDown = -1;
      }
    }

    if (priority < 5) {
      // Invulnerability powerup or IDDQD god mode -> golden eyes.
      if (player.cheatGod || player.powers[0 /* pw_invulnerability */] > 0) {
        priority = 4;
        faceIndex = ST_GODFACE;
        faceCount = 1;
      }
    }

    // Look left, center, or right once the current expression's timer expires.
    if (faceCount === 0) {
      faceIndex = calcPainOffset(player.health) + ((randomNumber >>> 0) % ST_NUMSTRAIGHTFACES);
      faceCount = ST_STRAIGHTFACECOUNT;
      priority = 0;
    }

    faceCount--;
    oldHealth = player.health;
  }

  function faceLump(): string {
    return FACE_LUMPS[faceIndex] ?? 'STFST01';
  }

  function build(player: PPlayer, hudScaleX = 1): Quad[] {
    return buildStatusBar(player, faceLump(), hudScaleX);
  }

  return { reset, tick, faceLump, build };
}

/** Build the status bar as a quad list, given the player and optional face lump / hudScaleX. */
export function buildStatusBar(player: PPlayer, faceOrScale?: string | number, hudScaleXArg = 1): Quad[] {
  const face = typeof faceOrScale === 'string' ? faceOrScale : undefined;
  const hudScaleX = typeof faceOrScale === 'number' ? faceOrScale : hudScaleXArg;
  const quads: Quad[] = [];

  // Repeatable widescreen side panels flanking STBAR on >4:3 displays.
  if (!import.meta.LITE) {
    for (const p of computeStatusBarSidePanels(hudScaleX, true, STBAR_SIDE_WIDTH, STBAR_SIDE_HEIGHT)) {
      quads.push({ name: STBAR_SIDE_NAME, x: p.x, y: p.y });
    }
  }

  // Background bar.
  quads.push({ name: 'STBAR', x: 0, y: ST_Y });
  quads.push({ name: 'STARMS', x: 104, y: ST_Y }); // arms panel background

  // Ammo for the current weapon (blank for fist/chainsaw).
  const ammoType = currentAmmoType(player);
  if (ammoType >= 0) {
    drawNum(quads, Math.max(0, Math.trunc(player.ammo[ammoType])), 44, 171, 'STTNUM', 14);
  }

  // Health, with a big percent sign (clamped >= 0 to match vanilla HUD display).
  drawNum(quads, Math.max(0, Math.trunc(player.health)), 90, 171, 'STTNUM', 14);
  quads.push({ name: 'STTPRCNT', x: 90, y: 171 });

  // Armour.
  drawNum(quads, Math.max(0, Math.trunc(player.armorPoints)), 221, 171, 'STTNUM', 14);
  quads.push({ name: 'STTPRCNT', x: 221, y: 171 });

  // Arms panel: two rows of three, showing digits 2-7 for weapons 1-6
  // (wp_pistol..wp_bfg). Vanilla st_stuff.c always renders all 6 slots:
  // yellow STYSNUM when owned, grey STGNUM when unowned.
  const armsX = [111, 123, 135, 111, 123, 135];
  const armsY = [172, 172, 172, 182, 182, 182];
  for (let i = 0; i < 6; i++) {
    const prefix = player.weaponOwned[i + 1] ? 'STYSNUM' : 'STGNUM';
    quads.push({ name: `${prefix}${i + 2}`, x: armsX[i], y: armsY[i] });
  }

  // Face.
  quads.push({ name: face ?? staticFaceLump(player), x: 143, y: 168 });

  // Per-type ammo counts on the far right, small yellow font: current amount
  // (right edge x=288) and maximum (x=314). Rows are keyed by ammotype but the
  // y's place them as BULL / SHEL / RCKT / CELL (bullets, shells, rockets, cells).
  const ammoY = [173, 179, 191, 185]; // indexed by ammo type (0..3)
  for (let t = 0; t < 4; t++) {
    drawNum(quads, Math.max(0, Math.trunc(player.ammo[t])), 288, ammoY[t], 'STYSNUM', 4);
    drawNum(quads, Math.max(0, Math.trunc(player.maxAmmo[t])), 314, ammoY[t], 'STYSNUM', 4);
  }

  // Keys: blue/yellow/red down the right edge.
  // Vanilla st_stuff.c: skull (cards[i+3]) takes precedence over keycard (cards[i]).
  const keyY = [171, 181, 191];
  for (let i = 0; i < 3; i++) {
    if (player.cards[i + 3]) {
      quads.push({ name: `STKEYS${i + 3}`, x: 239, y: keyY[i] });
    } else if (player.cards[i]) {
      quads.push({ name: `STKEYS${i}`, x: 239, y: keyY[i] });
    }
  }

  return quads;
}

/** ammotype_t of the ready weapon, or -1 for no-ammo weapons. */
function currentAmmoType(player: PPlayer): number {
  const ammo = weaponInfo[player.readyWeapon].ammo;
  return ammo === AM.am_noammo ? -1 : ammo;
}
