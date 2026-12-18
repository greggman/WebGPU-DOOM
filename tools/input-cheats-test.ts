// Automated unit tests for input hygiene, vanilla keyboard turn acceleration,
// classic key bindings, and cheat code parity.
//
// Run with: npm run test:input

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wad } from '../src/wad.js';
import { G_LoadLevel } from '../src/g_level.js';
import { createFreeCamera } from '../src/d_freecamera.js';
import {
  createGameInput,
  cheatCharFromKeyEvent,
  clampFrameDt,
  ANGLE_TURN,
  SLOW_TURN_TICS,
  FORWARD_RUN,
  SIDE_RUN,
  type KeyDownContext,
  type KeyEventLike,
  type TicCmd,
} from '../src/g_input.js';
import { M_CheatKey, M_ResetCheatBuffer, type CheatEnv } from '../src/m_cheat.js';
import { P_CheckAmmo, isWeaponAvailableInWad, ps_weapon, WEAPONTOP } from '../src/p_pspr.js';
import { BT_ATTACK, BT_USE, PST_DEAD, PST_LIVE } from '../src/p_user.js';
import { AM, MF, WP } from '../src/info.js';

const wadBuf = readFileSync('./doom1.wad');
const doom1Wad = new Wad(
  wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength) as ArrayBuffer,
);

let passed = 0;
function test(name: string, fn: () => void): void {
  M_ResetCheatBuffer();
  fn();
  passed++;
  console.log(`  ok  ${name}`);
}

function makeKey(
  code: string,
  key: string = code.startsWith('Key') ? code.slice(3).toLowerCase() : code,
  extra: Partial<KeyEventLike> = {},
): KeyEventLike & { prevented: boolean } {
  const ev = {
    code,
    key,
    repeat: false,
    metaKey: false,
    prevented: false,
    preventDefault() { ev.prevented = true; },
    ...extra,
  };
  return ev;
}

function makeCtx(overrides: Partial<KeyDownContext> = {}): {
  ctx: KeyDownContext;
  state: {
    consoleOpen: boolean;
    consoleToggles: number;
    consoleKeys: string[];
    menuActive: boolean;
    menuKeys: string[];
    menuOpens: number;
    automapActive: boolean;
    automapToggles: number;
    cheatChars: string[];
    pointerLockExits: number;
    audioUnlocks: number;
  };
} {
  const freeCam = createFreeCamera();
  const state = {
    consoleOpen: false,
    consoleToggles: 0,
    consoleKeys: [] as string[],
    menuActive: false,
    menuKeys: [] as string[],
    menuOpens: 0,
    automapActive: false,
    automapToggles: 0,
    cheatChars: [] as string[],
    pointerLockExits: 0,
    audioUnlocks: 0,
  };
  const ctx: KeyDownContext = {
    fromTextField: false,
    mode: 'play',
    playerState: PST_LIVE,
    get consoleOpen() { return state.consoleOpen; },
    toggleConsole: () => {
      state.consoleToggles++;
      state.consoleOpen = !state.consoleOpen;
      return state.consoleOpen;
    },
    onConsoleKey: (e) => {
      state.consoleKeys.push(e.code);
      if (e.code === 'Escape') state.consoleOpen = false;
    },
    get menuActive() { return state.menuActive; },
    menuKey: (code) => {
      if (!state.menuActive) {
        if (code === 'Escape') {
          state.menuActive = true;
          state.menuKeys.push(code);
          return true;
        }
        return false;
      }
      if (code === 'Escape') {
        state.menuActive = false;
        state.menuKeys.push(code);
        return true;
      }
      return false;
    },
    openMenu: () => { state.menuOpens++; state.menuActive = true; },
    automapToggle: () => { state.automapToggles++; state.automapActive = !state.automapActive; },
    automapKey: () => false,
    freeCam,
    onCheatChar: (ch) => state.cheatChars.push(ch),
    unlockAudio: () => { state.audioUnlocks++; },
    exitPointerLock: () => { state.pointerLockExits++; },
    ...overrides,
  };
  return { ctx, state };
}

function emptyCmd(): TicCmd {
  return { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 };
}

function typeCheat(seq: string, player: ReturnType<typeof G_LoadLevel>['player'], env: CheatEnv): void {
  for (const ch of seq) M_CheatKey(ch, player, env);
}

console.log('Running input hygiene, turn acceleration & cheat parity tests...');

// --- 1. Stuck keys on blur, visibilitychange, pointerlockchange, Meta, console ---

test('blur clears held keys, mouse buttons, turnHeld, and freeCam keys', () => {
  const input = createGameInput();
  const { ctx } = makeCtx();
  const cmd = emptyCmd();

  input.onKeyDown(makeKey('KeyW', 'w'), ctx);
  input.onKeyDown(makeKey('ArrowLeft', 'ArrowLeft'), ctx);
  input.onMouseDown(0, { mode: 'play', menuActive: false, consoleOpen: false, playerState: PST_LIVE, pointerLocked: true });
  input.onMouseDown(2, { mode: 'play', menuActive: false, consoleOpen: false, playerState: PST_LIVE, pointerLocked: true });
  input.onMouseMove(10, 0, true, 8, ctx.freeCam);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.forwardMove, FORWARD_RUN);
  assert.equal(input.turnHeld, 1);
  assert.equal(input.mouseFire, true);
  assert.equal(input.mouseUse, true);

  // Also test freeCam held keys cleared on blur.
  ctx.freeCam.toggle([0, 0, 0], 0);
  input.onKeyDown(makeKey('KeyW', 'w'), ctx);
  input.onBlur(ctx.freeCam);

  assert.equal(input.keys.size, 0);
  assert.equal(input.mouseFire, false);
  assert.equal(input.mouseUse, false);
  assert.equal(input.turnHeld, 0);
  input.buildTicCmd(cmd, false);
  assert.deepEqual(cmd, { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 });
  const before = ctx.freeCam.view().eye;
  ctx.freeCam.update(1);
  assert.deepEqual(ctx.freeCam.view().eye, before);
});

test('visibilitychange and pointerlockchange(false) clear held inputs while lock(true) preserves them', () => {
  const input = createGameInput();
  const { ctx } = makeCtx();

  input.onKeyDown(makeKey('KeyW', 'w'), ctx);
  input.onMouseDown(0, { mode: 'play', menuActive: false, consoleOpen: false, playerState: PST_LIVE, pointerLocked: true });

  // Acquiring pointer lock must not drop held inputs.
  input.onPointerLockChange(true, ctx.freeCam);
  assert.equal(input.keys.has('KeyW'), true);
  assert.equal(input.mouseFire, true);

  // Exiting pointer lock clears everything.
  input.onPointerLockChange(false, ctx.freeCam);
  assert.equal(input.keys.size, 0);
  assert.equal(input.mouseFire, false);

  // visibilitychange clears everything.
  input.onKeyDown(makeKey('KeyD', 'd'), ctx);
  input.onVisibilityChange(ctx.freeCam);
  assert.equal(input.keys.size, 0);
});

test('macOS Meta/Cmd chords clear held keys and never stick keys or trigger gameplay', () => {
  const input = createGameInput();
  const { ctx, state } = makeCtx();

  input.onKeyDown(makeKey('KeyW', 'w'), ctx);
  assert.equal(input.keys.has('KeyW'), true);

  // Pressing Cmd clears previously held keys so Cmd+Tab doesn't stick KeyW.
  const metaDown = makeKey('MetaLeft', 'Meta', { metaKey: true });
  input.onKeyDown(metaDown, ctx);
  assert.equal(input.keys.size, 0);
  assert.equal(metaDown.prevented, false);

  // Pressing Cmd+R / Cmd+W never adds to keys, never prevents default, never feeds cheats.
  state.cheatChars.length = 0;
  const cmdR = makeKey('KeyR', 'r', { metaKey: true });
  input.onKeyDown(cmdR, ctx);
  assert.equal(input.keys.has('KeyR'), false);
  assert.equal(cmdR.prevented, false);
  assert.equal(state.cheatChars.length, 0);

  // Releasing Meta also clears any held keys cleanly.
  input.onKeyDown(makeKey('KeyA', 'a'), ctx);
  input.onKeyUp({ code: 'MetaLeft' }, ctx.freeCam);
  assert.equal(input.keys.size, 0);
});

test('opening debug console clears held keys and exits pointer lock', () => {
  const input = createGameInput();
  const { ctx, state } = makeCtx();

  input.onKeyDown(makeKey('KeyW', 'w'), ctx);
  input.onMouseDown(0, { mode: 'play', menuActive: false, consoleOpen: false, playerState: PST_LIVE, pointerLocked: true });
  const bt = makeKey('Backquote', '`');
  input.onKeyDown(bt, ctx);

  assert.equal(state.consoleOpen, true);
  assert.equal(bt.prevented, true);
  assert.equal(input.keys.size, 0);
  assert.equal(input.mouseFire, false);
  assert.equal(state.pointerLockExits, 1);
});

// --- 2. e.repeat suppression ---

test('e.repeat is ignored on Tab, Escape, Backquote, screen advances, PST_DEAD, and M_CheatKey', () => {
  const input = createGameInput();
  const { ctx, state } = makeCtx();

  // Backquote repeat doesn't close/flicker console.
  input.onKeyDown(makeKey('Backquote', '`'), ctx);
  assert.equal(state.consoleOpen, true);
  input.onKeyDown(makeKey('Backquote', '`', { repeat: true }), ctx);
  assert.equal(state.consoleOpen, true);
  assert.equal(state.consoleToggles, 1);
  // Close console cleanly.
  input.onKeyDown(makeKey('Backquote', '`'), ctx);
  assert.equal(state.consoleOpen, false);

  // Tab repeat doesn't flicker automap.
  input.onKeyDown(makeKey('Tab', 'Tab'), ctx);
  assert.equal(state.automapActive, true);
  const tabRepeat = makeKey('Tab', 'Tab', { repeat: true });
  input.onKeyDown(tabRepeat, ctx);
  assert.equal(state.automapActive, true);
  assert.equal(state.automapToggles, 1);
  assert.equal(tabRepeat.prevented, true);

  // Escape repeat doesn't flicker menu.
  input.onKeyDown(makeKey('Escape', 'Escape'), ctx);
  assert.equal(state.menuActive, true);
  input.onKeyDown(makeKey('Escape', 'Escape', { repeat: true }), ctx);
  assert.equal(state.menuActive, true);
  // Close menu, then Escape repeat must not re-open it.
  input.onKeyDown(makeKey('Escape', 'Escape'), ctx);
  assert.equal(state.menuActive, false);
  input.onKeyDown(makeKey('Escape', 'Escape', { repeat: true }), ctx);
  assert.equal(state.menuActive, false);

  // Intermission & finale repeat doesn't trigger advance.
  const interCtx = makeCtx({ mode: 'intermission' }).ctx;
  input.onKeyDown(makeKey('Space', ' ', { repeat: true }), interCtx);
  assert.equal(input.consumeInterAdvance(), false);
  input.onKeyDown(makeKey('Space', ' '), interCtx);
  assert.equal(input.consumeInterAdvance(), true);

  const finCtx = makeCtx({ mode: 'finale' }).ctx;
  input.onKeyDown(makeKey('Enter', 'Enter', { repeat: true }), finCtx);
  assert.equal(input.consumeInterAdvance(), false);
  input.onKeyDown(makeKey('Enter', 'Enter'), finCtx);
  assert.equal(input.consumeInterAdvance(), true);

  // PST_DEAD repeat doesn't trigger respawn.
  const deadCtx = makeCtx({ mode: 'play', playerState: PST_DEAD }).ctx;
  input.onKeyDown(makeKey('Space', ' ', { repeat: true }), deadCtx);
  assert.equal(input.consumeDeadAdvance(), false);
  input.onKeyDown(makeKey('Space', ' '), deadCtx);
  assert.equal(input.consumeDeadAdvance(), true);

  // Cheat key repeat doesn't duplicate letters (idddqd -> still iddqd).
  state.cheatChars.length = 0;
  input.onKeyDown(makeKey('KeyI', 'i'), ctx);
  input.onKeyDown(makeKey('KeyD', 'd'), ctx);
  input.onKeyDown(makeKey('KeyD', 'd', { repeat: true }), ctx);
  input.onKeyDown(makeKey('KeyD', 'd'), ctx);
  input.onKeyDown(makeKey('KeyQ', 'q'), ctx);
  input.onKeyDown(makeKey('KeyD', 'd'), ctx);
  assert.equal(state.cheatChars.join(''), 'iddqd');
});

// --- 3. Vanilla keyboard turn acceleration ---

test('turnheld uses 320 for 6 slow tics then ramps to 640 (or 1280 with Shift) and resets on release', () => {
  const input = createGameInput();
  const { ctx } = makeCtx();
  const cmd = emptyCmd();

  // Normal left turn: 6 tics at 320, then 640.
  input.onKeyDown(makeKey('ArrowLeft', 'ArrowLeft'), ctx);
  const leftTurns: number[] = [];
  for (let i = 0; i < 9; i++) {
    input.buildTicCmd(cmd, false);
    leftTurns.push(cmd.angleTurn);
  }
  assert.deepEqual(leftTurns, [
    ...Array(SLOW_TURN_TICS).fill(ANGLE_TURN[2]),
    ANGLE_TURN[0], ANGLE_TURN[0], ANGLE_TURN[0],
  ]);

  // Release resets turnHeld to 0.
  input.onKeyUp({ code: 'ArrowLeft' }, ctx.freeCam);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.angleTurn, 0);
  assert.equal(input.turnHeld, 0);

  // Fast right turn (Shift held): 6 tics at -320, then -1280.
  input.onKeyDown(makeKey('ShiftLeft', 'Shift'), ctx);
  input.onKeyDown(makeKey('ArrowRight', 'ArrowRight'), ctx);
  const rightFast: number[] = [];
  for (let i = 0; i < 9; i++) {
    input.buildTicCmd(cmd, false);
    rightFast.push(cmd.angleTurn);
  }
  assert.deepEqual(rightFast, [
    ...Array(SLOW_TURN_TICS).fill(-ANGLE_TURN[2]),
    -ANGLE_TURN[1], -ANGLE_TURN[1], -ANGLE_TURN[1],
  ]);

  // Holding both Left and Right cancels to 0.
  input.onKeyDown(makeKey('ArrowLeft', 'ArrowLeft'), ctx);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.angleTurn, 0);
});

// --- 4. Classic key bindings, death/intermission inputs & preventDefault ---

test('classic bindings: Comma/Period strafe, ControlRight fire & advance, KeyE advance, RMB death respawn', () => {
  const input = createGameInput();
  const { ctx } = makeCtx();
  const cmd = emptyCmd();

  // Comma strafes left (-SIDE_RUN), Period strafes right (+SIDE_RUN).
  input.onKeyDown(makeKey('Comma', ','), ctx);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.sideMove, -SIDE_RUN);
  // KeyA + Comma does not double strafe speed.
  input.onKeyDown(makeKey('KeyA', 'a'), ctx);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.sideMove, -SIDE_RUN);
  input.onKeyUp({ code: 'KeyA' }, ctx.freeCam);
  // Comma + Period cancel out.
  input.onKeyDown(makeKey('Period', '.'), ctx);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.sideMove, 0);
  input.onKeyUp({ code: 'Comma' }, ctx.freeCam);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.sideMove, SIDE_RUN);
  input.onKeyUp({ code: 'Period' }, ctx.freeCam);

  // ControlRight fires (BT_ATTACK) and advances intermission/finale.
  input.onKeyDown(makeKey('ControlRight', 'Control'), ctx);
  input.buildTicCmd(cmd, false);
  assert.equal(cmd.buttons & BT_ATTACK, BT_ATTACK);
  input.onKeyUp({ code: 'ControlRight' }, ctx.freeCam);

  const interCtx = makeCtx({ mode: 'intermission' }).ctx;
  input.onKeyDown(makeKey('ControlRight', 'Control'), interCtx);
  assert.equal(input.consumeInterAdvance(), true);

  // KeyE advances intermission and finale.
  input.onKeyDown(makeKey('KeyE', 'e'), interCtx);
  assert.equal(input.consumeInterAdvance(), true);
  const finCtx = makeCtx({ mode: 'finale' }).ctx;
  input.onKeyDown(makeKey('KeyE', 'e'), finCtx);
  assert.equal(input.consumeInterAdvance(), true);

  // RMB triggers death respawn (both pointer-locked and unlocked); LMB never respawns.
  input.onMouseDown(0, { mode: 'play', menuActive: false, consoleOpen: false, playerState: PST_DEAD, pointerLocked: true });
  assert.equal(input.consumeDeadAdvance(), false);
  input.onMouseDown(2, { mode: 'play', menuActive: false, consoleOpen: false, playerState: PST_DEAD, pointerLocked: true });
  assert.equal(input.consumeDeadAdvance(), true);
  input.onMouseDown(2, { mode: 'play', menuActive: false, consoleOpen: false, playerState: PST_DEAD, pointerLocked: false });
  assert.equal(input.consumeDeadAdvance(), true);

  // PST_DEAD during attract demo must NOT arm deadAdvance on KeyE or RMB.
  const deadAttractCtx = makeCtx({ mode: 'attract', playerState: PST_DEAD, menuActive: true }).ctx;
  input.onKeyDown(makeKey('KeyE', 'e'), deadAttractCtx);
  assert.equal(input.consumeDeadAdvance(), false);
  input.onMouseDown(2, { mode: 'attract', menuActive: false, consoleOpen: false, playerState: PST_DEAD, pointerLocked: false });
  assert.equal(input.consumeDeadAdvance(), false);

  // Arrow keys and Enter call preventDefault() during gameplay (toolbar safety).
  for (const code of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Space']) {
    const ev = makeKey(code, code);
    input.onKeyDown(ev, ctx);
    assert.equal(ev.prevented, true, `expected preventDefault() on ${code}`);
  }

  // clampFrameDt clamps negative deltas to 0 and huge deltas to 250.
  assert.equal(clampFrameDt(100, 120), 0);
  assert.equal(clampFrameDt(116, 100), 16);
  assert.equal(clampFrameDt(5000, 100), 250);
});

// --- 5. Cheat code parity ---

test('shareware weapon guard excludes Plasma, BFG, and SSG on idkfa/idfa and P_CheckAmmo', () => {
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_fist), true);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_pistol), true);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_shotgun), true);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_chaingun), true);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_missile), true);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_chainsaw), true);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_plasma), false);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_bfg), false);
  assert.equal(isWeaponAvailableInWad(doom1Wad, WP.wp_supershotgun), false);

  const doom2Mock = { checkNumForName: () => 0 };
  assert.equal(isWeaponAvailableInWad(doom2Mock, WP.wp_plasma), true);
  assert.equal(isWeaponAvailableInWad(doom2Mock, WP.wp_bfg), true);
  assert.equal(isWeaponAvailableInWad(doom2Mock, WP.wp_supershotgun), true);

  const level = G_LoadLevel(doom1Wad, 'E1M1', 2);
  const { player } = level;
  const env: CheatEnv = { weaponAvailable: (wp) => isWeaponAvailableInWad(doom1Wad, wp) };

  typeCheat('idkfa', player, env);
  assert.equal(player.weaponOwned[WP.wp_shotgun], true);
  assert.equal(player.weaponOwned[WP.wp_chaingun], true);
  assert.equal(player.weaponOwned[WP.wp_missile], true);
  assert.equal(player.weaponOwned[WP.wp_chainsaw], true);
  assert.equal(player.weaponOwned[WP.wp_plasma], false);
  assert.equal(player.weaponOwned[WP.wp_bfg], false);
  assert.equal(player.weaponOwned[WP.wp_supershotgun], false);
  assert.equal(player.cards.every(Boolean), true);

  // Also test idfa on a fresh player.
  const level2 = G_LoadLevel(doom1Wad, 'E1M1', 2);
  typeCheat('idfa', level2.player, env);
  assert.equal(level2.player.weaponOwned[WP.wp_plasma], false);
  assert.equal(level2.player.weaponOwned[WP.wp_bfg], false);
  assert.equal(level2.player.weaponOwned[WP.wp_supershotgun], false);
  assert.equal(level2.player.cards.some(Boolean), false);

  // Even if plasma/BFG/SSG were somehow flagged owned in shareware, P_CheckAmmo skips them.
  const p = level2.player;
  p.psprites[ps_weapon].sy = WEAPONTOP;
  p.weaponOwned[WP.wp_plasma] = true;
  p.weaponOwned[WP.wp_bfg] = true;
  p.weaponOwned[WP.wp_supershotgun] = true;
  p.weaponOwned[WP.wp_chaingun] = false;
  p.weaponOwned[WP.wp_shotgun] = true;
  p.weaponOwned[WP.wp_missile] = false;
  p.weaponOwned[WP.wp_chainsaw] = false;
  p.readyWeapon = WP.wp_pistol;
  p.ammo[AM.am_clip] = 0;
  p.ammo[AM.am_shell] = 10;
  p.ammo[AM.am_cell] = 300;
  assert.equal(P_CheckAmmo(p), false);
  assert.equal(p.pendingWeapon, WP.wp_shotgun);

  // With only plasma/BFG/SSG flagged owned and cells=300, shareware P_CheckAmmo falls back to fist.
  p.psprites[ps_weapon].sy = WEAPONTOP;
  p.pendingWeapon = -1;
  p.weaponOwned[WP.wp_shotgun] = false;
  p.ammo[AM.am_shell] = 0;
  assert.equal(P_CheckAmmo(p), false);
  assert.equal(p.pendingWeapon, WP.wp_fist);
});

test('idbehold prints vanilla prompt and toggles every powerup ON then OFF without re-healing', () => {
  const { player } = G_LoadLevel(doom1Wad, 'E1M1', 2);

  typeCheat('idbehold', player, {});
  assert.equal(player.message, 'inVuln, Str, Inviso, Rad, Allmap, or Lite-amp');

  // Toggle v, i, r, a, l ON then OFF.
  const letters = ['v', 'i', 'r', 'a', 'l'] as const;
  const indices = [0, 2, 3, 4, 5];
  for (let k = 0; k < letters.length; k++) {
    const ch = letters[k];
    const idx = indices[k];
    M_ResetCheatBuffer();
    typeCheat(`idbehold${ch}`, player, {});
    assert.ok(player.powers[idx] > 0, `expected power ${ch} ON`);
    assert.equal(player.message, 'Power-up Toggled');
    if (idx === 2) assert.notEqual(player.mo!.flags & MF.MF_SHADOW, 0);

    M_ResetCheatBuffer();
    typeCheat(`idbehold${ch}`, player, {});
    assert.equal(player.powers[idx], 0, `expected power ${ch} OFF`);
    assert.equal(player.message, 'Power-up Toggled');
    if (idx === 2) assert.equal(player.mo!.flags & MF.MF_SHADOW, 0);
  }

  // Strength (berserk): turning ON heals to 100; turning OFF must NOT re-heal!
  player.health = 40;
  player.mo!.health = 40;
  M_ResetCheatBuffer();
  typeCheat('idbeholds', player, {});
  assert.ok(player.powers[1] > 0);
  assert.equal(player.health, 100);

  player.health = 42;
  player.mo!.health = 42;
  M_ResetCheatBuffer();
  typeCheat('idbeholds', player, {});
  assert.equal(player.powers[1], 0);
  assert.equal(player.health, 42);
});

test('idmus validates WAD music lump and prints IMPOSSIBLE SELECTION without changing music', () => {
  const { player } = G_LoadLevel(doom1Wad, 'E1M1', 2);
  let played: string[] = [];
  const env: CheatEnv = {
    music: (name) => {
      if (doom1Wad.checkNumForName(name) < 0) return false;
      played.push(name);
      return true;
    },
  };

  typeCheat('idmus13', player, env);
  assert.equal(player.message, 'MUSIC CHANGED');
  assert.deepEqual(played, ['D_E1M3']);

  typeCheat('idmus99', player, env);
  assert.equal(player.message, 'IMPOSSIBLE SELECTION');
  assert.deepEqual(played, ['D_E1M3']);

  typeCheat('idmus21', player, env);
  assert.equal(player.message, 'IMPOSSIBLE SELECTION');
  assert.deepEqual(played, ['D_E1M3']);
});

test('idclev emits Changing Level..., validates map, supports Shift+digit fallback, and idmypos/idchoppers/freeCam', () => {
  const { player } = G_LoadLevel(doom1Wad, 'E1M1', 2);
  const warps: string[] = [];
  const env: CheatEnv = {
    warp: (ep, map) => {
      const name = `E${ep}M${map}`;
      if (doom1Wad.checkNumForName(name) < 0) return false;
      warps.push(name);
      return true;
    },
  };

  // Valid warp (including same-map E1M1).
  typeCheat('idclev11', player, env);
  assert.equal(player.message, 'Changing Level...');
  assert.deepEqual(warps, ['E1M1']);

  // Invalid map in shareware does not warp or show "Changing Level...".
  player.message = '';
  typeCheat('idclev99', player, env);
  assert.equal(player.message, '');
  assert.deepEqual(warps, ['E1M1']);

  // Shift+digit fallback via e.code (Digit0..Digit9 / Numpad0..Numpad9).
  assert.equal(cheatCharFromKeyEvent('!', 'Digit1'), '1');
  assert.equal(cheatCharFromKeyEvent('@', 'Digit2'), '2');
  assert.equal(cheatCharFromKeyEvent(')', 'Digit0'), '0');
  assert.equal(cheatCharFromKeyEvent('End', 'Numpad1'), '1');
  assert.equal(cheatCharFromKeyEvent('I', 'KeyI'), 'i');

  const input = createGameInput();
  const { ctx } = makeCtx({
    onCheatChar: (ch) => M_CheatKey(ch, player, env),
  });
  M_ResetCheatBuffer();
  for (const [code, key] of [
    ['KeyI', 'I'], ['KeyD', 'D'], ['KeyC', 'C'], ['KeyL', 'L'], ['KeyE', 'E'], ['KeyV', 'V'],
    ['Digit1', '!'], ['Digit2', '@'],
  ]) {
    input.onKeyDown(makeKey(code, key), ctx);
  }
  assert.deepEqual(warps, ['E1M1', 'E1M2']);
  assert.equal(player.message, 'Changing Level...');

  // idmypos wraps 360 -> 0.
  player.mo!.angle = 0xffffffff;
  M_ResetCheatBuffer();
  typeCheat('idmypos', player, env);
  assert.ok(player.message.endsWith('ANGLE 0'), `expected ANGLE 0, got: ${player.message}`);

  player.mo!.angle = 0x40000000;
  M_ResetCheatBuffer();
  typeCheat('idmypos', player, env);
  assert.ok(player.message.endsWith('ANGLE 90'), `expected ANGLE 90, got: ${player.message}`);

  // idchoppers sets chainsaw owned + 1-tic invuln quirk (powers[0] = 1).
  player.powers[0] = 0;
  M_ResetCheatBuffer();
  typeCheat('idchoppers', player, env);
  assert.equal(player.weaponOwned[WP.wp_chainsaw], true);
  assert.equal(player.powers[0], 1);

  // freeCam.active suppresses M_CheatKey completely.
  const fcTest = makeCtx();
  fcTest.ctx.freeCam.toggle([0, 0, 0], 0);
  for (const [code, key] of [
    ['KeyI', 'i'], ['KeyD', 'd'], ['KeyD', 'd'], ['KeyQ', 'q'], ['KeyD', 'd'],
  ]) {
    input.onKeyDown(makeKey(code, key), fcTest.ctx);
  }
  assert.equal(fcTest.state.cheatChars.length, 0);
});

console.log(`\nAll ${passed} tests passed.`);
