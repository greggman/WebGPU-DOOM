import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Wad, detectGameMode, type GameMode } from '../src/wad.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import { AM, WP, weaponInfo } from '../src/info.js';
import { BFGCELLS, P_HasWeaponAmmo, WP_NOCHANGE, ps_weapon } from '../src/p_pspr.js';
import {
  BT_ATTACK,
  BT_CHANGE,
  BT_SPECIAL,
  BT_WEAPONMASK,
  BT_WEAPONSHIFT,
  PST_DEAD,
  PST_LIVE,
  P_PlayerThink,
  P_SelectWeapon,
  P_SetUserEnv,
} from '../src/p_user.js';
import {
  encodeWeaponChangeButton,
  isTextInputTarget,
  weaponSlotForGameplay,
  weaponSlotFromKeyEvent,
  type GameplayInputState,
} from '../src/g_input.js';
import { Menu } from '../src/m_menu.js';
import type { PPlayer } from '../src/p_local.js';

const PLAY_STATE: GameplayInputState = {
  mode: 'play',
  menuActive: false,
  consoleOpen: false,
  freeCamActive: false,
  playerDead: false,
};

function loadDoom1Wad(): Wad {
  const buf = readFileSync('./doom1.wad');
  return new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

/** Advance playsim tics until a weapon switch completes (or maxTics elapses). */
function tickUntilReady(player: PPlayer, targetWeapon: number, maxTics = 80): number {
  const readyState = weaponInfo[targetWeapon].readyState;
  for (let i = 0; i < maxTics; i++) {
    P_Ticker([player]);
    player.cmd.buttons = 0;
    if (
      player.readyWeapon === targetWeapon &&
      player.pendingWeapon === WP_NOCHANGE &&
      player.psprites[ps_weapon].state === readyState
    ) {
      return i + 1;
    }
  }
  return -1;
}

/** Press Digit1..Digit7 via g_input -> TicCmd -> P_Ticker and run until settled. */
function pressWeaponKeyAndTick(
  player: PPlayer,
  code: string,
  extraButtons = 0,
  ticks = 60,
): void {
  const slot = weaponSlotForGameplay({ code, key: code.slice(-1) }, PLAY_STATE);
  assert.notEqual(slot, null, `expected ${code} to map to a weapon slot`);
  player.cmd.buttons = encodeWeaponChangeButton(slot!) | extraButtons;
  P_Ticker([player]);
  player.cmd.buttons = 0;
  for (let i = 1; i < ticks; i++) {
    P_Ticker([player]);
  }
}

describe('g_input: keyboard mapping & focus guards', () => {
  it('maps Digit1..Digit7 to weapon slots 0..6 and encodes vanilla BT_CHANGE bits', () => {
    for (let i = 1; i <= 7; i++) {
      const slot = weaponSlotFromKeyEvent({ code: `Digit${i}`, key: String(i) });
      assert.equal(slot, i - 1);

      const buttons = encodeWeaponChangeButton(slot!);
      assert.notEqual(buttons & BT_CHANGE, 0);
      assert.equal((buttons & BT_WEAPONMASK) >> BT_WEAPONSHIFT, i - 1);
    }
  });

  it('uses event.code so Shift, Alt/Option, LCtrl fire, and non-US layouts work', () => {
    // Shift+1 -> '!', Option+3 -> '£', AZERTY top-row unshifted -> '&' / 'é'
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit1', key: '!' }), 0);
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit3', key: '£' }), 2);
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit1', key: '&' }), 0);
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit2', key: 'é' }), 1);
    // Fallback for virtual keyboards with empty code
    assert.equal(weaponSlotFromKeyEvent({ code: '', key: '5' }), 4);
  });

  it('ignores Meta shortcuts, key auto-repeat, and non-weapon digits', () => {
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit1', key: '1', metaKey: true }), null);
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit3', key: '3', repeat: true }), null);
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit0', key: '0' }), null);
    assert.equal(weaponSlotFromKeyEvent({ code: 'Digit8', key: '8' }), null);
    assert.equal(weaponSlotFromKeyEvent({ code: 'Numpad1', key: '1' }), null);
    assert.equal(encodeWeaponChangeButton(-1), 0);
    assert.equal(encodeWeaponChangeButton(7), 0);
  });

  it('blocks weapon switching when typing in UI inputs, selects, or contenteditable editors', () => {
    const inputs = [
      { tagName: 'INPUT' },
      { tagName: 'textarea' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
      { tagName: 'SPAN', isContentEditable: false, closest: (sel: string) => (sel.includes('contenteditable') ? {} : null) },
    ];
    for (const target of inputs) {
      assert.equal(isTextInputTarget(target), true);
      assert.equal(weaponSlotForGameplay({ code: 'Digit2', key: '2', target }, PLAY_STATE), null);
    }
    assert.equal(isTextInputTarget({ tagName: 'CANVAS', isContentEditable: false }), false);
    assert.equal(isTextInputTarget(null), false);
    assert.equal(
      weaponSlotForGameplay({ code: 'Digit2', key: '2', target: { tagName: 'CANVAS' } }, PLAY_STATE),
      1,
    );
  });

  it('blocks weapon switching while menu, console, free-cam, dead, or non-play screens are active', () => {
    const ev = { code: 'Digit3', key: '3' };
    assert.equal(weaponSlotForGameplay(ev, PLAY_STATE), 2);
    assert.equal(weaponSlotForGameplay(ev, { ...PLAY_STATE, menuActive: true }), null);
    assert.equal(weaponSlotForGameplay(ev, { ...PLAY_STATE, consoleOpen: true }), null);
    assert.equal(weaponSlotForGameplay(ev, { ...PLAY_STATE, freeCamActive: true }), null);
    assert.equal(weaponSlotForGameplay(ev, { ...PLAY_STATE, playerDead: true }), null);
    for (const mode of ['title', 'attract', 'intermission', 'finale'] as const) {
      assert.equal(weaponSlotForGameplay(ev, { ...PLAY_STATE, mode }), null);
    }

    // Menu stays open when Digit1 is pressed; menu consumes the key and gameplay guard blocks switching.
    const menu = new Menu({ newGame: () => {} });
    menu.open();
    assert.equal(menu.key('Digit1'), true);
    assert.equal(menu.active, true);
    assert.equal(weaponSlotForGameplay({ code: 'Digit1', key: '1' }, { ...PLAY_STATE, menuActive: menu.active }), null);
  });
});

describe('wad: detectGameMode', () => {
  it('identifies shareware, registered, and commercial IWADs', () => {
    const wad = loadDoom1Wad();
    assert.equal(detectGameMode(wad), 'shareware');
    assert.equal(detectGameMode({ checkNumForName: (n) => (n === 'E2M1' ? 1 : -1) }), 'registered');
    assert.equal(detectGameMode({ checkNumForName: (n) => (n === 'MAP01' ? 1 : -1) }), 'commercial');
  });
});

describe('p_user + p_pspr: vanilla DOOM weapon switching rules', () => {
  function makeFreshLevel(gameMode: GameMode = 'commercial') {
    const wad = loadDoom1Wad();
    const level = G_LoadLevel(wad, 'E1M1', 2);
    P_SetUserEnv({ gameMode: () => gameMode });
    // Let initial pistol finish raising to ready state.
    assert.ok(tickUntilReady(level.player, WP.wp_pistol) > 0);
    return level;
  }

  function giveAllWeaponsAndAmmo(player: PPlayer): void {
    for (let i = 0; i < 9; i++) player.weaponOwned[i] = true;
    player.ammo = [...player.maxAmmo];
  }

  it('switches across all 1-7 slots in DOOM II (commercial) including Fist/Chainsaw and Shotgun/SSG toggles', () => {
    const { player } = makeFreshLevel('commercial');
    giveAllWeaponsAndAmmo(player);

    // 1 from Pistol -> Chainsaw (owned) -> 1 again -> Fist -> 1 again -> Chainsaw
    pressWeaponKeyAndTick(player, 'Digit1');
    assert.equal(player.readyWeapon, WP.wp_chainsaw);
    pressWeaponKeyAndTick(player, 'Digit1');
    assert.equal(player.readyWeapon, WP.wp_fist);
    pressWeaponKeyAndTick(player, 'Digit1');
    assert.equal(player.readyWeapon, WP.wp_chainsaw);

    // 2 -> Pistol
    pressWeaponKeyAndTick(player, 'Digit2');
    assert.equal(player.readyWeapon, WP.wp_pistol);

    // 3 from Pistol -> Super Shotgun -> 3 again -> Shotgun -> 3 again -> Super Shotgun
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_supershotgun);
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_shotgun);
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_supershotgun);

    // 4 -> Chaingun
    pressWeaponKeyAndTick(player, 'Digit4');
    assert.equal(player.readyWeapon, WP.wp_chaingun);

    // 5 -> Rocket Launcher
    pressWeaponKeyAndTick(player, 'Digit5');
    assert.equal(player.readyWeapon, WP.wp_missile);

    // 6 -> Plasma Rifle
    pressWeaponKeyAndTick(player, 'Digit6');
    assert.equal(player.readyWeapon, WP.wp_plasma);

    // 7 -> BFG 9000
    pressWeaponKeyAndTick(player, 'Digit7');
    assert.equal(player.readyWeapon, WP.wp_bfg);
  });

  it('selects Fist on 1 when Chainsaw is not owned', () => {
    const { player } = makeFreshLevel('shareware');
    assert.equal(player.weaponOwned[WP.wp_chainsaw], false);
    pressWeaponKeyAndTick(player, 'Digit1');
    assert.equal(player.readyWeapon, WP.wp_fist);
    // Pressing 1 again stays on Fist without triggering a switch.
    assert.equal(P_SelectWeapon(player, WP.wp_fist, 'shareware'), false);
    assert.equal(player.pendingWeapon, WP_NOCHANGE);
  });

  it('respects shareware and DOOM 1 (registered) weapon availability rules', () => {
    // Shareware (doom1.wad): 1-5 work, 3 never picks SSG, 6/7 blocked even if cheated.
    const { player } = makeFreshLevel('shareware');
    giveAllWeaponsAndAmmo(player);

    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_shotgun);
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_shotgun);

    pressWeaponKeyAndTick(player, 'Digit6');
    assert.equal(player.readyWeapon, WP.wp_shotgun);
    pressWeaponKeyAndTick(player, 'Digit7');
    assert.equal(player.readyWeapon, WP.wp_shotgun);

    // Registered (DOOM 1): 6 (Plasma) and 7 (BFG) work, but 3 stays regular Shotgun.
    P_SetUserEnv({ gameMode: () => 'registered' });
    pressWeaponKeyAndTick(player, 'Digit6');
    assert.equal(player.readyWeapon, WP.wp_plasma);
    pressWeaponKeyAndTick(player, 'Digit7');
    assert.equal(player.readyWeapon, WP.wp_bfg);
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_shotgun);
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_shotgun);
  });

  it('only switches when weapon is owned and has enough ammo', () => {
    const { player } = makeFreshLevel('commercial');

    // Unowned shotgun/chaingun/rocket/plasma/BFG are rejected even with ammo.
    player.ammo = [50, 50, 300, 50];
    for (const code of ['Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7']) {
      pressWeaponKeyAndTick(player, code);
      assert.equal(player.readyWeapon, WP.wp_pistol);
    }

    // Owned weapons with insufficient ammo are rejected.
    giveAllWeaponsAndAmmo(player);
    player.ammo = [0, 0, 0, 0];
    // Melee (1 -> Chainsaw / Fist) always works with 0 ammo.
    pressWeaponKeyAndTick(player, 'Digit1');
    assert.equal(player.readyWeapon, WP.wp_chainsaw);
    pressWeaponKeyAndTick(player, 'Digit1');
    assert.equal(player.readyWeapon, WP.wp_fist);

    // Pistol (0 clips), Shotgun/SSG (0 shells), Chaingun (0 clips), RL (0 rockets), Plasma/BFG (0 cells) all fail.
    for (const slot of [WP.wp_pistol, WP.wp_shotgun, WP.wp_chaingun, WP.wp_missile, WP.wp_plasma, WP.wp_bfg]) {
      assert.equal(P_SelectWeapon(player, slot, 'commercial'), false);
    }

    // 1 shell: SSG needs 2 shells, so Digit3 falls back cleanly to regular Shotgun!
    player.ammo[AM.am_shell] = 1;
    assert.equal(P_HasWeaponAmmo(player, WP.wp_supershotgun), false);
    assert.equal(P_HasWeaponAmmo(player, WP.wp_shotgun), true);
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_shotgun);

    // 39 cells: enough for Plasma (1), NOT enough for BFG (BFGCELLS = 40).
    player.ammo[AM.am_cell] = BFGCELLS - 1;
    assert.equal(P_SelectWeapon(player, WP.wp_bfg, 'commercial'), false);
    pressWeaponKeyAndTick(player, 'Digit6');
    assert.equal(player.readyWeapon, WP.wp_plasma);

    // 40 cells: BFG succeeds.
    player.ammo[AM.am_cell] = BFGCELLS;
    pressWeaponKeyAndTick(player, 'Digit7');
    assert.equal(player.readyWeapon, WP.wp_bfg);
  });

  it('handles SSG-only ownership, BT_SPECIAL, dead player, firing+switch, and mid-lower retargeting', () => {
    const { player } = makeFreshLevel('commercial');
    giveAllWeaponsAndAmmo(player);

    // Owning only SSG (no regular Shotgun): 3 selects SSG and second 3 stays on SSG.
    player.weaponOwned[WP.wp_shotgun] = false;
    pressWeaponKeyAndTick(player, 'Digit3');
    assert.equal(player.readyWeapon, WP.wp_supershotgun);
    assert.equal(P_SelectWeapon(player, WP.wp_shotgun, 'commercial'), false);
    assert.equal(player.readyWeapon, WP.wp_supershotgun);

    // BT_SPECIAL clears regular buttons and must not trigger weapon switch.
    player.weaponOwned[WP.wp_shotgun] = true;
    player.cmd.buttons = BT_SPECIAL | encodeWeaponChangeButton(WP.wp_chaingun);
    P_PlayerThink(player, 1);
    assert.equal(player.pendingWeapon, WP_NOCHANGE);

    // Switching while holding fire (BT_ATTACK | BT_CHANGE) lowers and switches cleanly.
    pressWeaponKeyAndTick(player, 'Digit4', BT_ATTACK);
    assert.equal(player.readyWeapon, WP.wp_chaingun);

    // Mid-lower retargeting: start lowering Chaingun -> Rocket, then press 4 (back to Chaingun)
    // while already in downState — must keep pendingWeapon valid and never crash in A_Lower.
    player.cmd.buttons = encodeWeaponChangeButton(WP.wp_missile);
    P_Ticker([player]);
    assert.equal(player.psprites[ps_weapon].state, weaponInfo[WP.wp_chaingun].downState);
    assert.equal(player.pendingWeapon, WP.wp_missile);

    player.cmd.buttons = encodeWeaponChangeButton(WP.wp_chaingun);
    P_Ticker([player]);
    player.cmd.buttons = 0;
    assert.equal(player.pendingWeapon, WP.wp_chaingun);
    assert.ok(tickUntilReady(player, WP.wp_chaingun) > 0);
    assert.equal(player.readyWeapon, WP.wp_chaingun);

    // Rapid double-tap Digit1 from Pistol while Pistol is lowering toggles Chainsaw -> Fist directly.
    pressWeaponKeyAndTick(player, 'Digit2');
    assert.equal(player.readyWeapon, WP.wp_pistol);
    player.cmd.buttons = encodeWeaponChangeButton(WP.wp_fist);
    P_Ticker([player]);
    assert.equal(player.pendingWeapon, WP.wp_chainsaw);
    assert.equal(player.psprites[ps_weapon].state, weaponInfo[WP.wp_pistol].downState);
    player.cmd.buttons = encodeWeaponChangeButton(WP.wp_fist);
    P_Ticker([player]);
    player.cmd.buttons = 0;
    assert.equal(player.pendingWeapon, WP.wp_fist);
    assert.ok(tickUntilReady(player, WP.wp_fist) > 0);
    assert.equal(player.readyWeapon, WP.wp_fist);

    // Cancelling a pending switch before lowering starts clears pendingWeapon to WP_NOCHANGE.
    player.psprites[ps_weapon].state = weaponInfo[WP.wp_fist].atkState;
    assert.equal(P_SelectWeapon(player, WP.wp_pistol, 'commercial'), true);
    assert.equal(player.pendingWeapon, WP.wp_pistol);
    assert.equal(P_SelectWeapon(player, WP.wp_fist, 'commercial'), true); // toggles to chainsaw while fist is ready
    assert.equal(player.pendingWeapon, WP.wp_chainsaw);
    assert.equal(P_SelectWeapon(player, WP.wp_fist, 'commercial'), true); // toggles back to fist -> cancels pending
    assert.equal(player.pendingWeapon, WP_NOCHANGE);

    // Dead player ignores weapon switches.
    player.state = PST_DEAD;
    player.health = 0;
    assert.equal(P_SelectWeapon(player, WP.wp_pistol, 'commercial'), false);
    player.state = PST_LIVE;
  });
});
