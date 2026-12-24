// Automated tests for menu pause, Pause key, smooth resume (no dt spikes),
// pointer-lock exit via Escape, and attract/title demo preservation.
//
// Runs headless against the real DOOM playsim (G_LoadLevel + P_Ticker on E1M1).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Wad } from '../src/wad.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker, P_LevelTime } from '../src/p_ticker.js';
import { P_SpawnMissile } from '../src/p_mobj.js';
import { BT_ATTACK } from '../src/p_user.js';
import { MF, MT } from '../src/info.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { Menu, menuLumps } from '../src/m_menu.js';
import { PauseController, MS_PER_TIC, type GameMode } from '../src/pause.js';
import { readDemo } from '../src/demo.js';

const wadBuf = readFileSync('./doom1.wad');
const wad = new Wad(wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength) as ArrayBuffer);

interface MobjSnap {
  type: number;
  x: number;
  y: number;
  z: number;
  momx: number;
  momy: number;
  state: number;
  tics: number;
  health: number;
}

function snapshotThings(level: ReturnType<typeof G_LoadLevel>): MobjSnap[] {
  const out: MobjSnap[] = [];
  for (const sec of level.sim.sectors) {
    for (let m = sec.thingList; m; m = m.snext) {
      if (m.player) continue;
      out.push({
        type: m.type,
        x: m.x,
        y: m.y,
        z: m.z,
        momx: m.momx,
        momy: m.momy,
        state: m.state,
        tics: m.tics,
        health: m.health,
      });
    }
  }
  return out;
}

function stepPlayFrame(
  pause: PauseController,
  nowMs: number,
  mode: GameMode,
  menuActive: boolean,
  player: ReturnType<typeof G_LoadLevel>['player'],
): number {
  const frozen = pause.isSimFrozen({ mode, menuActive, melting: false, devFrozen: false });
  pause.clock.beginFrame(nowMs, frozen);
  if (frozen) return 0;
  let ran = 0;
  while (pause.clock.hasTic()) {
    P_Ticker([player]);
    pause.clock.consumeTic();
    ran++;
  }
  return ran;
}

test('opening menu during active E1M1 combat pauses tics, enemy AI, projectiles, damage, and levelTime', () => {
  // Load E1M1 on Ultra-Violence (skill 3) so enemies are immediately active near the entry rooms.
  const level = G_LoadLevel(wad, 'E1M1', 3);
  const { player } = level;
  const playerMo = player.mo!;

  // Find a living enemy on E1M1 (e.g. a Zombieman) and place the player in sight of it.
  let enemy = null;
  for (const sec of level.sim.sectors) {
    for (let m = sec.thingList; m; m = m.snext) {
      if ((m.flags & MF.MF_COUNTKILL) && m.health > 0 && m.type === MT.MT_POSSESSED) {
        enemy = m;
        break;
      }
    }
    if (enemy) break;
  }
  assert.ok(enemy, 'expected at least one Zombieman in E1M1');

  // Position player nearby facing the enemy and fire once to wake enemies up.
  playerMo.x = enemy.x - 160 * FRACUNIT;
  playerMo.y = enemy.y;
  playerMo.angle = 0;
  const sec = level.sectorAt(playerMo.x, playerMo.y);
  playerMo.z = playerMo.floorZ = sec.floorHeight;
  player.viewZ = (playerMo.z + player.viewHeight) | 0;

  let t = 1000;
  const pause = new PauseController(t);
  let clearCount = 0;
  let unlockCount = 0;
  const menu = new Menu({
    newGame: () => {},
    onActiveChange: (active) => {
      const fx = pause.onMenuActiveChange(active, t);
      if (fx.shouldClearInput) clearCount++;
      if (fx.shouldExitPointerLock) unlockCount++;
    },
  });

  // Fire a shot so monsters alert and start chasing/attacking.
  player.cmd.buttons = BT_ATTACK;
  for (let i = 0; i < 6; i++) {
    t += 16.67;
    stepPlayFrame(pause, t, 'play', menu.active, player);
  }
  player.cmd.buttons = 0;

  // Also launch a live enemy fireball toward the player so we verify projectiles freeze too.
  const missile = P_SpawnMissile(enemy, playerMo, MT.MT_TROOPSHOT);
  assert.ok(missile, 'expected enemy projectile to spawn');

  // Step a few frames of active combat until enemy has moved/acted and projectile is flying.
  const beforeCombatTime = P_LevelTime();
  const initialMissileX = missile.x;
  for (let i = 0; i < 25; i++) {
    t += 16.67;
    stepPlayFrame(pause, t, 'play', menu.active, player);
  }
  assert.ok(P_LevelTime() > beforeCombatTime, 'levelTime must advance during active play');
  assert.notEqual(missile.x, initialMissileX, 'projectile must move during active play');

  // Press Escape to open the menu.
  assert.equal(menu.key('Escape'), true);
  assert.equal(menu.active, true);
  assert.equal(pause.isPaused('play', menu.active), true);
  assert.equal(clearCount, 1);
  assert.equal(unlockCount, 1);

  const frozenTime = P_LevelTime();
  const frozenHealth = player.health;
  const frozenDamageCount = player.damageCount;
  const frozenThings = snapshotThings(level);
  const frozenMissile = { x: missile.x, y: missile.y, z: missile.z, state: missile.state, tics: missile.tics };

  // Simulate 10 full seconds (600 frames at 60Hz) + a giant 5s frame jump while menu is open.
  for (let i = 0; i < 600; i++) {
    t += 16.67;
    const ran = stepPlayFrame(pause, t, 'play', menu.active, player);
    assert.equal(ran, 0, 'zero sim tics must run while menu is open');
  }
  t += 5000;
  assert.equal(stepPlayFrame(pause, t, 'play', menu.active, player), 0);

  // Navigate into submenus (Options -> Sound Volume -> back) and confirm sim stays frozen.
  menu.key('ArrowDown'); // Options
  menu.key('Enter');
  t += 1000;
  assert.equal(stepPlayFrame(pause, t, 'play', menu.active, player), 0);
  menu.key('Escape'); // back to Main (still open!)
  assert.equal(menu.active, true);
  t += 1000;
  assert.equal(stepPlayFrame(pause, t, 'play', menu.active, player), 0);

  // Verify world state is bit-for-bit frozen across the entire 17-second pause.
  assert.equal(P_LevelTime(), frozenTime, 'levelTime must not advance while menu is open');
  assert.equal(player.health, frozenHealth, 'player must take no damage while menu is open');
  assert.equal(player.damageCount, frozenDamageCount, 'damage flash counter must freeze while menu is open');
  assert.deepEqual(
    { x: missile.x, y: missile.y, z: missile.z, state: missile.state, tics: missile.tics },
    frozenMissile,
    'in-flight projectile must freeze while menu is open',
  );
  assert.deepEqual(snapshotThings(level), frozenThings, 'all monsters and things must stay completely frozen');

  // Press Escape at Main menu root to close menu and resume gameplay.
  assert.equal(menu.key('Escape'), true);
  assert.equal(menu.active, false);
  assert.equal(pause.isPaused('play', menu.active), false);

  // First frame after resume (even after 17 seconds paused): NO catch-up spike!
  t += 16.67;
  const firstFrameTics = stepPlayFrame(pause, t, 'play', menu.active, player);
  assert.ok(firstFrameTics <= 1, `expected <= 1 tic on first resumed frame, got ${firstFrameTics}`);

  // Next frame (another 16.67ms): resumes at normal 35Hz pace.
  t += 16.67;
  const secondFrameTics = stepPlayFrame(pause, t, 'play', menu.active, player);
  assert.equal(firstFrameTics + secondFrameTics, 1, 'should run exactly 1 tic over 33.3ms on resume');
  assert.equal(P_LevelTime(), frozenTime + 1);

  // Run another second of combat: projectile/enemies resume and eventually damage the player.
  for (let i = 0; i < 120; i++) {
    t += 16.67;
    stepPlayFrame(pause, t, 'play', menu.active, player);
  }
  assert.ok(P_LevelTime() > frozenTime + 50, 'levelTime should advance normally after closing menu');
  assert.ok(
    player.health < frozenHealth || missile.x !== frozenMissile.x,
    'combat and projectiles should resume smoothly after closing menu',
  );
});

test('closing menu after a background-tab stall never causes a multi-tic dt catch-up spike', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;

  let t = 500;
  const pause = new PauseController(t);
  const menu = new Menu({
    newGame: () => {},
    onActiveChange: (active) => { pause.onMenuActiveChange(active, t); },
  });

  // Run one tic normally.
  t += 30;
  assert.equal(stepPlayFrame(pause, t, 'play', false, player), 1);

  // Open menu, then simulate a 60-second background tab with ZERO animation frames.
  menu.open();
  t += 60_000;

  // User returns and immediately closes menu before any rAF runs, then next rAF fires 200ms late.
  menu.close();
  t += 200;
  const ticsOnResumedFrame = stepPlayFrame(pause, t, 'play', false, player);
  assert.equal(ticsOnResumedFrame, 1, 'resumed frame must clamp to at most 1 tic, never an 8-tic spike');

  // Subsequent 16.67ms frames accumulate smoothly without leftover backlog.
  t += 16.67;
  assert.equal(stepPlayFrame(pause, t, 'play', false, player), 0);
  t += 16.67;
  assert.equal(stepPlayFrame(pause, t, 'play', false, player), 1);
  assert.ok(pause.clock.pendingMs() < MS_PER_TIC);
});

test('exiting pointer lock during gameplay opens menu and pauses immediately', () => {
  let t = 1000;
  const pause = new PauseController(t);
  const menu = new Menu({
    newGame: () => {},
    onActiveChange: (active) => { pause.onMenuActiveChange(active, t); },
  });

  // Acquire pointer lock in active play.
  const lockRx = pause.handlePointerLockChange(true, { mode: 'play', menuActive: false, consoleOpen: false }, t);
  assert.equal(lockRx.shouldOpenMenu, false);
  assert.equal(lockRx.shouldExitPointerLock, false);
  assert.equal(pause.isPointerLocked(), true);

  // Browser consumes first Escape press and exits pointer lock without firing keydown('Escape').
  t += 500;
  const unlockRx = pause.handlePointerLockChange(false, { mode: 'play', menuActive: false, consoleOpen: false }, t);
  assert.equal(unlockRx.shouldOpenMenu, true, 'pointer lock exit in gameplay must trigger menu open');
  assert.equal(unlockRx.shouldClearInput, true, 'pointer lock exit must clear held inputs');
  menu.open();
  assert.equal(menu.active, true);
  assert.equal(pause.isPaused('play', menu.active), true);

  // If a browser also fires a trailing duplicate Escape keydown 5ms later, absorb it so menu stays open.
  assert.equal(pause.shouldSuppressDuplicateEscape(t + 5), true);
  // Intentional Escape press 120ms later is NOT suppressed and closes the menu.
  assert.equal(pause.shouldSuppressDuplicateEscape(t + 120), false);
  assert.equal(menu.key('Escape'), true);
  assert.equal(menu.active, false);
  assert.equal(pause.isPaused('play', menu.active), false);

  // Programmatic unlock (e.g. opening console or entering intermission) must NOT open the menu.
  t += 200;
  pause.handlePointerLockChange(true, { mode: 'play', menuActive: false, consoleOpen: false }, t);
  pause.markProgrammaticUnlock();
  const progRx = pause.handlePointerLockChange(false, { mode: 'play', menuActive: false, consoleOpen: false }, t + 10);
  assert.equal(progRx.shouldOpenMenu, false, 'programmatic unlock must not auto-open menu');

  // Late pointer-lock grant arriving after menu already opened must immediately request exitPointerLock.
  menu.open();
  const lateRx = pause.handlePointerLockChange(true, { mode: 'play', menuActive: true, consoleOpen: false }, t + 20);
  assert.equal(lateRx.shouldExitPointerLock, true);
});

test('Pause key toggles gameplay pause with M_PAUSE banner independently of menu', () => {
  assert.ok(menuLumps().includes('M_PAUSE'), 'M_PAUSE lump must be preloaded in HUD atlas');

  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  let t = 1000;
  const pause = new PauseController(t);
  const menu = new Menu({
    newGame: () => {},
    onActiveChange: (active) => { pause.onMenuActiveChange(active, t); },
  });

  // Pause key is ignored on title/attract screens.
  assert.equal(pause.toggleUserPause('title', false, t), false);
  assert.equal(pause.toggleUserPause('attract', false, t), false);

  // Pause key in active gameplay freezes sim and shows M_PAUSE.
  assert.equal(pause.toggleUserPause('play', false, t), true);
  assert.equal(pause.isPaused('play', false), true);
  assert.equal(pause.showPauseBanner('play', false), true);

  const frozenTime = P_LevelTime();
  t += 2000;
  assert.equal(stepPlayFrame(pause, t, 'play', false, player), 0);
  assert.equal(P_LevelTime(), frozenTime);

  // Opening menu while Pause-paused hides M_PAUSE banner while keeping sim frozen;
  // closing menu returns to Pause-paused state (matching original DOOM).
  menu.open();
  assert.equal(pause.showPauseBanner('play', true), false);
  assert.equal(pause.isPaused('play', true), true);
  menu.close();
  assert.equal(pause.showPauseBanner('play', false), true);
  assert.equal(pause.isPaused('play', false), true);

  // Pressing Pause again resumes smoothly without dt spike.
  assert.equal(pause.toggleUserPause('play', false, t), true);
  assert.equal(pause.isPaused('play', false), false);
  assert.equal(pause.showPauseBanner('play', false), false);
  t += 30;
  assert.equal(stepPlayFrame(pause, t, 'play', false, player), 1);
  assert.equal(P_LevelTime(), frozenTime + 1);
});

test('attract demos and title screens keep advancing behind the menu, while toolbar pause freezes all modes', () => {
  const demo = readDemo(wad, 'DEMO1');
  const level = G_LoadLevel(wad, `E${demo.episode}M${demo.map}`, demo.skill);
  const { player } = level;

  let t = 1000;
  const pause = new PauseController(t);
  const menu = new Menu({
    newGame: () => {},
    onActiveChange: (active) => { pause.onMenuActiveChange(active, t); },
  });

  // Open menu on title screen: title countdown must NOT freeze.
  menu.open();
  assert.equal(pause.isPaused('title', menu.active), false);
  assert.equal(pause.isSimFrozen({ mode: 'title', menuActive: true, melting: false, devFrozen: false }), false);

  // Open menu during attract demo: demo must keep playing behind the menu (vanilla !demoplayback).
  assert.equal(pause.isPaused('attract', menu.active), false);
  assert.equal(pause.isSimFrozen({ mode: 'attract', menuActive: true, melting: false, devFrozen: false }), false);

  const demoStartTime = P_LevelTime();
  for (let i = 0; i < 10; i++) {
    t += 30;
    const frozen = pause.isSimFrozen({ mode: 'attract', menuActive: menu.active, melting: false, devFrozen: false });
    pause.clock.beginFrame(t, frozen);
    while (pause.clock.hasTic()) {
      const c = demo.cmds[P_LevelTime()];
      player.cmd.forwardMove = c.forwardMove;
      player.cmd.sideMove = c.sideMove;
      player.cmd.angleTurn = c.angleTurn;
      player.cmd.buttons = c.buttons;
      P_Ticker([player]);
      pause.clock.consumeTic();
    }
  }
  assert.ok(P_LevelTime() > demoStartTime + 5, 'attract demo must keep ticking while menu is open');

  // Post-process toolbar pause (`__game.togglePause()`) still freezes even title & attract modes.
  assert.equal(pause.toggleToolbarPause(t), true);
  assert.equal(pause.isSimFrozen({ mode: 'title', menuActive: false, melting: false, devFrozen: false }), true);
  assert.equal(pause.isSimFrozen({ mode: 'attract', menuActive: false, melting: false, devFrozen: false }), true);
  assert.equal(pause.isSimFrozen({ mode: 'play', menuActive: false, melting: false, devFrozen: false }), true);
  assert.equal(pause.toggleToolbarPause(t), false);
  assert.equal(pause.isPaused('play', false), false);
});

test('opening mobile web config sheet pauses active E1M1 combat and resumes cleanly without dt spike', () => {
  const level = G_LoadLevel(wad, 'E1M1', 3);
  const { player } = level;
  let t = 1000;
  const pause = new PauseController(t);

  // Step active play first.
  for (let i = 0; i < 6; i++) {
    t += 30;
    stepPlayFrame(pause, t, 'play', false, player);
  }
  const timeBefore = P_LevelTime();
  assert.ok(timeBefore >= 5);

  // Open mobile web config sheet -> pauses play without showing M_PAUSE banner.
  const openFx = pause.setWebConfigOpen(true, t);
  assert.equal(openFx.shouldClearInput, true);
  assert.equal(openFx.shouldExitPointerLock, true);
  assert.equal(pause.isWebConfigOpen(), true);
  assert.equal(pause.isPaused('play', false), true);
  assert.equal(pause.showPauseBanner('play', false), false);
  // Attract demos and title screens keep cycling behind the sheet.
  assert.equal(pause.isPaused('title', false), false);
  assert.equal(pause.isPaused('attract', false), false);

  // 10 seconds pass while configuring settings -> zero sim tics run.
  for (let i = 0; i < 100; i++) {
    t += 100;
    assert.equal(stepPlayFrame(pause, t, 'play', false, player), 0);
  }
  assert.equal(P_LevelTime(), timeBefore);

  // Close sheet -> returns straight to play with <= 1 tic on first frame (no catch-up spike).
  const closeFx = pause.setWebConfigOpen(false, t);
  assert.equal(closeFx.shouldClearInput, false);
  assert.equal(pause.isWebConfigOpen(), false);
  assert.equal(pause.isPaused('play', false), false);

  t += 200;
  const resumedTics = stepPlayFrame(pause, t, 'play', false, player);
  assert.equal(resumedTics, 1, 'resuming from web config must clamp to <= 1 tic');
  assert.equal(P_LevelTime(), timeBefore + 1);
});
