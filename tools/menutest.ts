// Automated unit tests for menus, F-keys, gamma correction, screen size border,
// Pause/M_PAUSE, intermission par times & polish, Episode 1 finale, attract loop,
// browser chord guards, ENDOOM decoding, and localStorage options persistence.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Wad } from '../src/wad.js';
import { decodePatch, decodeFlat, type IndexedImage } from '../src/patch.js';
import { setSoundBackend } from '../src/s_sound.js';
import {
  Menu, menuLumps, QUIT_MESSAGES, QUIT_SOUNDS, ENDGAME_PROMPT, SHAREWARE_NOTICE,
} from '../src/m_menu.js';
import {
  GAMMA_TABLE, GAMMA_MESSAGES, buildPaletteRGBA, PALETTE_COUNT,
} from '../src/palette.js';
import {
  PAR_E1, PAR_E2, PAR_E3, PAR_DOOM2, parTimeForMap, nextMapName,
  intermissionPercent, createIntermission, wiLumps,
} from '../src/wi_stuff.js';
import { createFinale, E1TEXT, TEXTSPEED, TEXTWAIT, finaleFlats } from '../src/f_finale.js';
import { computeViewRect, buildViewBorder, borderLumps, borderFlats } from '../src/viewborder.js';
import { attractStep, isBrowserChord, isModifierOnlyKey } from '../src/attract.js';
import {
  DEFAULT_OPTIONS, OPTIONS_STORAGE_KEY, loadOptions, saveOptions, sanitizeOptions,
  type DoomOptions,
} from '../src/options.js';
import { decodeEndoom, ENDOOM_COLS, ENDOOM_ROWS } from '../src/endoom.js';
import { fontLumps } from '../src/st_stuff.js';

// Load real doom1.wad so every patch/flat/PLAYPAL/ENDOOM assertion verifies real WAD assets.
const wadBuf = fs.readFileSync('doom1.wad');
const wad = new Wad(wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength));

const patchOf = new Map<string, IndexedImage>();
for (const name of [...menuLumps(), ...fontLumps(), ...wiLumps(), ...borderLumps(), 'TITLEPIC', 'CREDIT']) {
  if (!patchOf.has(name) && wad.checkNumForName(name) >= 0) {
    patchOf.set(name, decodePatch(wad.lump(name)));
  }
}
for (const name of [...finaleFlats(), ...borderFlats()]) {
  if (!patchOf.has(name) && wad.checkNumForName(name) >= 0) {
    patchOf.set(name, decodeFlat(wad.lump(name)));
  }
}

const playedSfx: string[] = [];
setSoundBackend({
  startSound: (_origin, sfx) => { playedSfx.push(sfx); },
  changeMusic: () => {},
  stopMusic: () => {},
});

let passed = 0;
function test(name: string, fn: () => void): void {
  playedSfx.length = 0;
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running Card #24 unit test suite...');

// 1. Menu key isolation (zero leaked keys) + pointer consumption
test('Menu consumes all unhandled keys & clicks while active (zero gameplay leak)', () => {
  const menu = new Menu({ newGame: () => {} });
  assert.equal(menu.active, false);

  // While closed, gameplay keys are NOT consumed.
  for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'ControlLeft', 'Tab', 'Pause', 'Space']) {
    assert.equal(menu.key(k), false, `closed menu must not consume ${k}`);
  }
  assert.equal(menu.pointerDown(100, 100, 0, patchOf), false);

  // Open menu with Escape.
  assert.equal(menu.key('Escape'), true);
  assert.equal(menu.active, true);

  // While open, EVERY gameplay / automap / cheat key MUST be consumed.
  for (const [code, ch] of [
    ['KeyW', 'w'], ['KeyA', 'a'], ['KeyS', 's'], ['KeyD', 'd'],
    ['KeyE', 'e'], ['ControlLeft', 'Control'], ['Tab', 'Tab'],
    ['KeyI', 'i'], ['KeyD', 'd'], ['KeyQ', 'q'], ['Digit1', '1'], ['KeyZ', 'z'],
  ]) {
    assert.equal(menu.key(code, ch), true, `open menu must consume ${code}`);
  }
  // Pointer clicks anywhere on canvas while menu active are always consumed.
  assert.equal(menu.pointerDown(5, 5, 0, patchOf), true);
  assert.equal(menu.pointerMove(5, 5, patchOf), true);
});

// 2. Vanilla first-letter (alphaKey) shortcuts & mouse hover/click on items & sliders
test('Menu alphaKey shortcuts, mouse hover, and slider click navigation', () => {
  let screenSizeVal = DEFAULT_OPTIONS.screenSize;
  const menu = new Menu({
    newGame: () => {},
    setScreenSize: (sz) => { screenSizeVal = sz; },
  });
  menu.open();
  assert.equal(menu.selectedIndex, 0);

  // First-letter shortcuts on Main menu: o=Options, l=Load, s=Save, r=Read This!, q=Quit, n=New Game
  menu.key('KeyO', 'o'); assert.equal(menu.selectedIndex, 1);
  menu.key('KeyL', 'l'); assert.equal(menu.selectedIndex, 2);
  menu.key('KeyS', 's'); assert.equal(menu.selectedIndex, 3);
  menu.key('KeyR', 'r'); assert.equal(menu.selectedIndex, 4);
  menu.key('KeyQ', 'q'); assert.equal(menu.selectedIndex, 5);
  menu.key('KeyN', 'n'); assert.equal(menu.selectedIndex, 0);

  // Enter Options via mouse hover + click on item 1 (y = 64 + 16 = 80, x = 97..180)
  menu.pointerMove(120, 84, patchOf);
  assert.equal(menu.selectedIndex, 1);
  menu.pointerDown(120, 84, 0, patchOf);
  assert.equal(menu.currentMenuId, 'options');

  // Press 'm' twice in Options: toggles between Messages (1) and Mouse Sensitivity (4).
  menu.key('KeyM', 'm'); assert.equal(menu.selectedIndex, 1);
  menu.key('KeyM', 'm'); assert.equal(menu.selectedIndex, 4);
  menu.key('KeyM', 'm'); assert.equal(menu.selectedIndex, 1);

  // Click Screen Size slider notch 2 (item 3 at y = 37 + 3*16 = 85; slider row at y = 101; notch 2 at x = 60 + 8 + 2*8 + 4 = 88)
  menu.pointerDown(88, 105, 0, patchOf);
  assert.equal(screenSizeVal, 2);
  assert.equal(menu.getOptions().screenSize, 2);

  // Right click pops back to Main menu
  menu.pointerDown(10, 10, 2, patchOf);
  assert.equal(menu.currentMenuId, 'main');
});

// 3. Read This! (HELP1 -> HELP2 -> return to menu & F1 shortcut)
test('Read This! displays HELP1 -> HELP2 -> returns cleanly (menu and F1)', () => {
  const menu = new Menu({
    newGame: () => {},
    hasLump: (n) => wad.checkNumForName(n) >= 0,
  });

  // Via Main Menu -> Read This!
  menu.open();
  menu.key('KeyR', 'r');
  menu.key('Enter');
  assert.equal(menu.currentMenuId, 'read1');
  const q1 = menu.build(patchOf);
  assert.deepEqual(q1, [{ name: 'HELP1', x: 0, y: 0 }]);

  // Advance to HELP2
  menu.key('Enter');
  assert.equal(menu.currentMenuId, 'read2');
  const q2 = menu.build(patchOf);
  assert.deepEqual(q2, [{ name: 'HELP2', x: 0, y: 0 }]);

  // Backspace returns to HELP1, Enter advances back to HELP2
  menu.key('Backspace');
  assert.equal(menu.currentMenuId, 'read1');
  menu.key('Space');
  assert.equal(menu.currentMenuId, 'read2');

  // Unhandled keys do not leak while on Read This!
  assert.equal(menu.key('KeyW', 'w'), true);

  // Finish HELP2 -> returns to Main Menu (not closed!)
  menu.key('Enter');
  assert.equal(menu.active, true);
  assert.equal(menu.currentMenuId, 'main');
  menu.close();

  // Via F1 directly from gameplay -> HELP1 -> HELP2 -> closes cleanly
  assert.equal(menu.key('F1'), true);
  assert.equal(menu.currentMenuId, 'read1');
  menu.key('Space');
  assert.equal(menu.currentMenuId, 'read2');
  menu.key('Space');
  assert.equal(menu.active, false);
});

// 4. Episode Select (M_EPISOD, M_EPI1..3 + Shareware notice) & M_SKILL title
test('Episode Select shows Shareware notice on E2/E3 and Skill draws M_SKILL at (54, 38)', () => {
  let started: [number, number] | null = null;
  const menu = new Menu({
    newGame: (sk, ep = 1) => { started = [sk, ep]; },
    hasEpisode: (ep) => wad.checkNumForName(`E${ep}M1`) >= 0,
    hasLump: (n) => wad.checkNumForName(n) >= 0,
  });

  menu.open();
  menu.key('Enter'); // New Game -> Episode Select
  assert.equal(menu.currentMenuId, 'episode');
  const epQuads = menu.build(patchOf);
  assert.ok(epQuads.some((q) => q.name === 'M_EPISOD' && q.x === 54 && q.y === 38));
  assert.ok(epQuads.some((q) => q.name === 'M_EPI1'));
  assert.ok(epQuads.some((q) => q.name === 'M_EPI2'));
  assert.ok(epQuads.some((q) => q.name === 'M_EPI3'));

  // Choosing E2 on shareware triggers Shareware modal
  menu.key('ArrowDown');
  menu.key('Enter');
  assert.equal(menu.modalActive, true);
  assert.equal(menu.modalMessage, SHAREWARE_NOTICE);
  // Modifier-only key does NOT dismiss notice; real key dismisses back to Episode Select
  menu.key('ShiftLeft');
  assert.equal(menu.modalActive, true);
  menu.key('Space');
  assert.equal(menu.modalActive, false);
  assert.equal(menu.currentMenuId, 'episode');

  // Choose E1 -> Skill menu with BOTH M_NEWG (96,14) AND M_SKILL (54,38) and default cursor 2 (M_HURT)
  menu.key('ArrowUp');
  menu.key('Enter');
  assert.equal(menu.currentMenuId, 'skill');
  assert.equal(menu.selectedIndex, 2);
  const skQuads = menu.build(patchOf);
  assert.ok(skQuads.some((q) => q.name === 'M_NEWG' && q.x === 96 && q.y === 14));
  assert.ok(skQuads.some((q) => q.name === 'M_SKILL' && q.x === 54 && q.y === 38));

  // Confirm skill plays sfx_pistol and invokes newGame(2, 1)
  playedSfx.length = 0;
  menu.key('Enter');
  assert.deepEqual(started, [2, 1]);
  assert.ok(playedSfx.includes('sfx_pistol'));
  assert.equal(menu.active, false);
});

// 5. End Game (M_ENDGAM / F7) & Quit Game (M_QUITG / F10) modal Y/N dialogs + ENDOOM
test('End Game & Quit Game modal Y/N dialogs, random endmsg + quit SFX, and ENDOOM decode', () => {
  let inGame = false;
  let ended = 0;
  let quit = 0;
  const menu = new Menu({
    newGame: () => {},
    isInGame: () => inGame,
    endGame: () => { ended++; },
    quitGame: () => { quit++; },
    random: () => 0.25, // deterministic index 2
  });

  // End Game outside gameplay -> sfx_oof, no modal
  assert.equal(menu.key('F7'), true);
  assert.equal(menu.modalActive, false);
  assert.ok(playedSfx.includes('sfx_oof'));

  // End Game during gameplay -> Y/N modal
  inGame = true;
  assert.equal(menu.key('F7'), true);
  assert.equal(menu.modalActive, true);
  assert.equal(menu.modalMessage, ENDGAME_PROMPT);
  // Random keys don't dismiss Y/N modal
  assert.equal(menu.key('KeyW', 'w'), true);
  assert.equal(menu.modalActive, true);
  // N cancels and closes menu (since opened from F7 while menu was closed)
  menu.key('KeyN', 'n');
  assert.equal(menu.modalActive, false);
  assert.equal(menu.active, false);
  assert.equal(ended, 0);

  // Confirm End Game with Y from Options menu (item 0 = M_ENDGAM)
  menu.open();
  menu.key('KeyO', 'o');
  menu.key('Enter');
  assert.equal(menu.currentMenuId, 'options');
  assert.ok(menu.build(patchOf).some((q) => q.name === 'M_ENDGAM'));
  menu.key('Enter');
  assert.equal(menu.modalActive, true);
  menu.key('KeyY', 'y');
  assert.equal(ended, 1);
  assert.equal(menu.active, false);

  // Quit Game via F10 -> vanilla random endmsg + Y plays quit SFX and calls quitGame
  playedSfx.length = 0;
  assert.equal(menu.key('F10'), true);
  assert.equal(menu.modalActive, true);
  assert.ok(menu.modalMessage!.includes(QUIT_MESSAGES[2]));
  assert.ok(menu.modalMessage!.includes('(press y to quit)'));
  menu.key('KeyY', 'y');
  assert.equal(quit, 1);
  assert.ok(playedSfx.includes(QUIT_SOUNDS[2]));
  assert.equal(menu.active, false);

  // ENDOOM lump decodes to 25x80 with authentic Doom text and CP437 box chars
  const endoom = decodeEndoom(wad.lump('ENDOOM'));
  assert.equal(endoom.length, ENDOOM_ROWS);
  assert.equal(endoom[0].length, ENDOOM_COLS);
  const fullText = endoom.map((r) => r.map((c) => c.ch).join('')).join('\n');
  assert.ok(fullText.includes('DOOM: Knee-Deep in the Dead'));
});

// 6. F-keys (F4/F5/F8/F11), forced HUD messages, and F2/F3/F6/F9 untouched
test('F4/F5/F8/F11 shortcuts, forced Messages OFF/ON & Detail/Gamma messages, F2/F3/F6/F9 free', () => {
  const msgs: Array<{ msg: string; force?: boolean }> = [];
  const gammas: number[] = [];
  const menu = new Menu({
    newGame: () => {},
    setGamma: (g) => { gammas.push(g); },
    showMessage: (msg, force) => { msgs.push({ msg, force }); },
  });

  // F2/F3/F6/F9 are wired to Card #9 Save/Load & Quicksave/Quickload shortcuts (F12 stays unused).
  for (const fk of ['F2', 'F3', 'F6', 'F9']) {
    assert.equal(menu.key(fk), true, `${fk} should handle Card #9 save/load`);
    assert.ok(menu.hasMessage() || menu.currentMenuId === 'load', `${fk} opens save/load state`);
    menu.key('Space');
    menu.close();
  }
  assert.equal(menu.key('F12'), false);

  // F4 opens Sound Volume directly
  assert.equal(menu.key('F4'), true);
  assert.equal(menu.currentMenuId, 'sound');
  menu.close();

  // F5 toggles detail + forced message
  assert.equal(menu.key('F5'), true);
  assert.deepEqual(msgs[msgs.length - 1], { msg: 'Low detail', force: true });
  assert.equal(menu.key('F5'), true);
  assert.deepEqual(msgs[msgs.length - 1], { msg: 'High detail', force: true });

  // F8 toggles messages OFF (still force-displayed!) then ON
  assert.equal(menu.key('F8'), true);
  assert.equal(menu.getOptions().messagesOn, false);
  assert.deepEqual(msgs[msgs.length - 1], { msg: 'Messages OFF', force: true });
  assert.equal(menu.key('F8'), true);
  assert.equal(menu.getOptions().messagesOn, true);
  assert.deepEqual(msgs[msgs.length - 1], { msg: 'Messages ON', force: true });

  // F11 cycles gamma 1 -> 2 -> 3 -> 4 -> 0 with exact vanilla messages
  for (const expected of [1, 2, 3, 4, 0]) {
    assert.equal(menu.key('F11'), true);
    assert.equal(menu.getOptions().gamma, expected);
    assert.equal(gammas[gammas.length - 1], expected);
    assert.deepEqual(msgs[msgs.length - 1], { msg: GAMMA_MESSAGES[expected], force: true });
  }
});

// 7. Per-menu lastOn memory & 35Hz skull blink cadence
test('Per-menu lastOn cursor memory and 35Hz skull blink (8 tics per flip)', () => {
  const menu = new Menu({ newGame: () => {} });
  menu.open();
  menu.key('ArrowDown'); // Options (index 1)
  menu.key('Enter');     // Push Options
  menu.key('ArrowDown'); // Messages (index 1)
  menu.key('ArrowDown'); // Detail (index 2)
  assert.equal(menu.selectedIndex, 2);

  // Pop back to Main -> remembers Options (1)
  menu.key('Escape');
  assert.equal(menu.currentMenuId, 'main');
  assert.equal(menu.selectedIndex, 1);

  // Re-enter Options -> remembers Detail (2)
  menu.key('Enter');
  assert.equal(menu.selectedIndex, 2);

  // Close & reopen Main -> still remembers Options (1)
  menu.close();
  menu.open();
  assert.equal(menu.selectedIndex, 1);

  // Skull blinks every 8 tics at 35Hz
  assert.equal(menu.skullFrame, 0);
  for (let i = 0; i < 7; i++) { menu.tick(); assert.equal(menu.skullFrame, 0); }
  menu.tick(); // 8th tic flips to 1
  assert.equal(menu.skullFrame, 1);
  for (let i = 0; i < 7; i++) { menu.tick(); assert.equal(menu.skullFrame, 1); }
  menu.tick(); // 16th tic flips back to 0
  assert.equal(menu.skullFrame, 0);
});

// 8. Vanilla gammatable[5][256] and PLAYPAL transforms
test('gammatable[5][256] matches linuxdoom-1.10 and brightens PLAYPAL', () => {
  assert.equal(GAMMA_TABLE.length, 5);
  for (let g = 0; g < 5; g++) {
    assert.equal(GAMMA_TABLE[g].length, 256);
    for (let i = 1; i < 256; i++) {
      assert.ok(GAMMA_TABLE[g][i] >= GAMMA_TABLE[g][i - 1], `non-monotonic at gamma=${g}, i=${i}`);
    }
    assert.equal(GAMMA_TABLE[g][255], 255);
  }
  // Vanilla table landmark values
  assert.equal(GAMMA_TABLE[0][0], 1);
  assert.equal(GAMMA_TABLE[0][127], 128);
  assert.equal(GAMMA_TABLE[0][128], 128);
  assert.equal(GAMMA_TABLE[4][0], 16);
  assert.equal(GAMMA_TABLE[4][64], 128);
  assert.equal(GAMMA_TABLE[4][127], 180);
  assert.equal(GAMMA_TABLE[4][128], 181);

  const playpal = wad.lump('PLAYPAL');
  const rgba0 = buildPaletteRGBA(playpal, 0);
  const rgba4 = buildPaletteRGBA(playpal, 4);
  assert.equal(rgba0.length, PALETTE_COUNT * 256 * 4);
  assert.equal(rgba4.length, PALETTE_COUNT * 256 * 4);
  // Every entry is brighter or equal at gamma 4 vs gamma 0, and alpha is 255.
  let brighterCount = 0;
  for (let i = 0; i < PALETTE_COUNT * 256; i++) {
    assert.equal(rgba0[i * 4 + 3], 255);
    assert.equal(rgba4[i * 4 + 3], 255);
    for (let c = 0; c < 3; c++) {
      assert.ok(rgba4[i * 4 + c] >= rgba0[i * 4 + c]);
      if (rgba4[i * 4 + c] > rgba0[i * 4 + c]) brighterCount++;
    }
  }
  assert.ok(brighterCount > 5000);
});

// 9. Screen Size (-/=) view rect & beveled FLOOR7_2 + BRDR_* frame
test('Screen Size slider (0..8 -> screenblocks 3..11) and beveled border quads', () => {
  const r3 = computeViewRect(0);
  assert.deepEqual(r3, { screenblocks: 3, x: 112, y: 60, w: 96, h: 48, bordered: true, statusBar: true });
  const r9 = computeViewRect(6);
  assert.deepEqual(r9, { screenblocks: 9, x: 16, y: 12, w: 288, h: 144, bordered: true, statusBar: true });
  const r10 = computeViewRect(7);
  assert.deepEqual(r10, { screenblocks: 10, x: 0, y: 0, w: 320, h: 168, bordered: false, statusBar: true });
  const r11 = computeViewRect(8);
  assert.deepEqual(r11, { screenblocks: 11, x: 0, y: 0, w: 320, h: 200, bordered: false, statusBar: false });

  // Border quads for screenblocks 9 include tiled FLOOR7_2 + all 8 BRDR_* lumps
  const b9 = buildViewBorder(r9, patchOf);
  const names = new Set(b9.map((q) => q.name));
  assert.ok(names.has('FLOOR7_2'));
  for (const bl of borderLumps()) assert.ok(names.has(bl), `missing ${bl}`);

  // No border quads for screenblocks 10 & 11
  assert.equal(buildViewBorder(r10, patchOf).length, 0);
  assert.equal(buildViewBorder(r11, patchOf).length, 0);

  // Menu -/= hotkey adjustments clamp 0..8 and play sfx_stnmov
  const menu = new Menu({ newGame: () => {} }, { screenSize: 7 });
  menu.adjustScreenSize(-1);
  assert.equal(menu.getOptions().screenSize, 6);
  assert.ok(playedSfx.includes('sfx_stnmov'));
  menu.adjustScreenSize(1);
  menu.adjustScreenSize(1);
  assert.equal(menu.getOptions().screenSize, 8);
  playedSfx.length = 0;
  menu.adjustScreenSize(1); // already maxed -> clamped, no sound
  assert.equal(menu.getOptions().screenSize, 8);
  assert.equal(playedSfx.length, 0);
});

// 10. Intermission Par times, secret-return routing, didsecret splat, 0-init & 0% zero-total
test('Intermission PAR_E1/E2/E3/DOOM2, secret routing, didsecret splat, 0-init & 0% zero-total', () => {
  assert.deepEqual([...PAR_E1], [30, 75, 120, 90, 165, 180, 180, 30, 165]);
  assert.equal(parTimeForMap('E1M5'), 165);
  assert.equal(parTimeForMap('E1M6'), 180);
  assert.equal(parTimeForMap('E1M7'), 180);
  assert.equal(parTimeForMap('E1M9'), 165);
  assert.equal(parTimeForMap('E2M6'), PAR_E2[5]);
  assert.equal(parTimeForMap('E3M2'), PAR_E3[1]);
  assert.equal(parTimeForMap('E4M1'), 0);
  assert.equal(parTimeForMap('MAP01'), PAR_DOOM2[0]);
  assert.equal(parTimeForMap('MAP17'), 420);

  // Secret-return routing
  assert.equal(nextMapName('E1M3', true), 'E1M9');
  assert.equal(nextMapName('E1M9', false), 'E1M4');
  assert.equal(nextMapName('E2M9', false), 'E2M6');
  assert.equal(nextMapName('E3M9', false), 'E3M7');
  assert.equal(nextMapName('E4M9', false), 'E4M3');
  assert.equal(nextMapName('MAP15', true), 'MAP31');
  assert.equal(nextMapName('MAP31', true), 'MAP32');
  assert.equal(nextMapName('MAP31', false), 'MAP16');
  assert.equal(nextMapName('MAP32', false), 'MAP16');

  // 0-total percentage is vanilla 0% (not 100%)
  assert.equal(intermissionPercent(0, 0), 0);
  assert.equal(intermissionPercent(5, 10), 50);

  // Counters initialize to 0 (even steps 0 -> 2 -> 4, never -1 -> 1 -> 3!)
  const wi = createIntermission();
  wi.start({ last: 0, next: 1, kills: 10, items: 0, secret: 0, time: 6, par: 30, didsecret: true });
  // During initial 35-tic pause (spState=1), kills % is blank
  for (let i = 0; i < 34; i++) wi.tick();
  assert.equal(wi.draw(patchOf).some((q) => q.name === 'WIPCNT'), false);
  // 35th tic enters spState=2 with cntKills=0 -> draws WINUM0!
  wi.tick();
  const qAt0 = wi.draw(patchOf).filter((q) => q.y === 50 && q.name.startsWith('WINUM'));
  assert.deepEqual(qAt0.map((q) => q.name), ['WINUM0']);
  // 36th tic increments by 2 -> draws WINUM2 (never WINUM1!)
  wi.tick();
  const qAt2 = wi.draw(patchOf).filter((q) => q.y === 50 && q.name.startsWith('WINUM'));
  assert.deepEqual(qAt2.map((q) => q.name), ['WINUM2']);

  // didsecret splats node 8 (E1M9 at [71, 24]) on ShowNextLoc
  wi.advance(); wi.tick(); // snap tally
  wi.advance(); wi.tick(); // enter ShowNextLoc
  const nextQuads = wi.draw(patchOf);
  assert.ok(nextQuads.some((q) => q.name === 'WISPLAT' && q.x === 71 && q.y === 24), 'expected WISPLAT on E1M9 node 8');

  // Without didsecret, node 8 has NO splat
  wi.start({ last: 3, next: 4, kills: 100, items: 100, secret: 100, time: 30, par: 90, didsecret: false });
  wi.advance(); wi.tick();
  wi.advance(); wi.tick();
  assert.equal(wi.draw(patchOf).some((q) => q.name === 'WISPLAT' && q.x === 71 && q.y === 24), false);
});

// 11. Authentic Episode 1 Finale (FLOOR4_8 flat, 3-tic typewriter, skip, stage 1 HELP2/CREDIT)
test('Episode 1 Finale tiles FLOOR4_8, types at 3 tics/char, skips to HELP2/CREDIT with wipe', () => {
  const fin = createFinale();
  fin.start({ episode: 1, shareware: true });
  assert.equal(fin.stage, 0);
  assert.equal(fin.visibleChars, 0);

  // Stage 0 renders 20 tiled FLOOR4_8 quads (5x4) and 0 text chars before tic 13
  for (let i = 0; i < 12; i++) fin.tick();
  assert.equal(fin.visibleChars, 0);
  const q0 = fin.draw(patchOf);
  assert.equal(q0.filter((q) => q.name === 'FLOOR4_8').length, 20);
  assert.equal(q0.filter((q) => q.name.startsWith('STCFN')).length, 0);

  // Tic 13 -> 1 char ('O'); tic 16 -> 2 chars ('O','n') at TEXTSPEED = 3
  fin.tick();
  assert.equal(fin.visibleChars, 1);
  assert.equal(fin.draw(patchOf).filter((q) => q.name.startsWith('STCFN')).length, 1);
  for (let i = 0; i < TEXTSPEED; i++) fin.tick();
  assert.equal(fin.visibleChars, 2);

  // First advance() reveals complete E1TEXT immediately
  fin.advance();
  assert.equal(fin.stage, 0);
  assert.equal(fin.visibleChars, E1TEXT.length);

  // Second advance() transitions to stage 1 (HELP2 in shareware) with wipe requested
  fin.advance();
  assert.equal(fin.stage, 1);
  assert.equal(fin.consumeWipe(), true);
  assert.equal(fin.consumeWipe(), false);
  assert.deepEqual(fin.draw(patchOf), [{ name: 'HELP2', x: 0, y: 0 }]);

  // Third advance() finishes finale
  fin.advance();
  assert.equal(fin.done, true);

  // Registered WAD shows CREDIT on stage 1 AND auto-advances after TEXTSPEED*len + TEXTWAIT
  fin.start({ episode: 1, shareware: false });
  const targetTics = E1TEXT.length * TEXTSPEED + TEXTWAIT + 1;
  for (let i = 0; i < targetTics; i++) fin.tick();
  assert.equal(fin.stage, 1);
  assert.equal(fin.consumeWipe(), true);
  assert.deepEqual(fin.draw(patchOf), [{ name: 'CREDIT', x: 0, y: 0 }]);
});

// 12. Attract loop sequence & browser chord / modifier-only key guards
test('Attract loop matches TITLEPIC->DEMO1->CREDIT->DEMO2->HELP2->DEMO3 and ignores browser chords', () => {
  const seq = [0, 1, 2, 3, 4, 5, 6].map((i) => attractStep(i, true));
  assert.deepEqual(seq, [
    { kind: 'page', name: 'TITLEPIC', tics: 170 },
    { kind: 'demo', num: 1 },
    { kind: 'page', name: 'CREDIT', tics: 200 },
    { kind: 'demo', num: 2 },
    { kind: 'page', name: 'HELP2', tics: 200 },
    { kind: 'demo', num: 3 },
    { kind: 'page', name: 'TITLEPIC', tics: 170 },
  ]);

  assert.equal(isBrowserChord({ code: 'F12', key: 'F12' }), true);
  assert.equal(isBrowserChord({ code: 'KeyR', key: 'r', metaKey: true }), true);
  assert.equal(isBrowserChord({ code: 'KeyR', key: 'r', ctrlKey: true }), true);
  assert.equal(isBrowserChord({ code: 'Tab', key: 'Tab', altKey: true }), true);
  // Bare ControlLeft (fire) is NOT a browser chord
  assert.equal(isBrowserChord({ code: 'ControlLeft', key: 'Control', ctrlKey: true }), false);
  assert.equal(isBrowserChord({ code: 'F11', key: 'F11' }), false);

  assert.equal(isModifierOnlyKey('ShiftLeft'), true);
  assert.equal(isModifierOnlyKey('ControlLeft'), true);
  assert.equal(isModifierOnlyKey('MetaLeft'), true);
  assert.equal(isModifierOnlyKey('AltRight'), true);
  assert.equal(isModifierOnlyKey('Enter'), false);
  assert.equal(isModifierOnlyKey('Space'), false);
});

// 13. localStorage options persistence & sanitization
test('Options persistence round-trips cleanly and recovers from corrupt/out-of-range storage', () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };

  // Fresh storage yields defaults
  assert.deepEqual(loadOptions(mockStorage), DEFAULT_OPTIONS);

  // Menu changes persist automatically via onOptionsChange -> saveOptions
  const menu = new Menu({
    newGame: () => {},
    onOptionsChange: (opts) => saveOptions(opts, mockStorage),
  }, loadOptions(mockStorage));

  menu.key('F5'); // detail -> 1
  menu.key('F8'); // messagesOn -> false
  menu.key('F11'); // gamma -> 1
  menu.key('F11'); // gamma -> 2
  menu.adjustScreenSize(-2); // screenSize 7 -> 5
  menu.key('F4'); // Sound Volume
  menu.key('ArrowRight'); // sfxVol 8 -> 9
  menu.key('ArrowDown');
  menu.key('ArrowLeft'); // musVol 8 -> 7

  const saved = loadOptions(mockStorage);
  assert.deepEqual(saved, {
    sfxVol: 9,
    musVol: 7,
    screenSize: 5,
    messagesOn: false,
    detail: 1,
    gamma: 2,
  });

  // Booting a fresh Menu restores all 6 persisted options and pushes them through hooks
  let restoredGamma = -1;
  let restoredScreen = -1;
  let restoredMsg = true;
  const menu2 = new Menu({
    newGame: () => {},
    setGamma: (g) => { restoredGamma = g; },
    setScreenSize: (s) => { restoredScreen = s; },
    setMessages: (m) => { restoredMsg = m; },
  }, loadOptions(mockStorage));
  assert.deepEqual(menu2.getOptions(), saved);
  assert.equal(restoredGamma, 2);
  assert.equal(restoredScreen, 5);
  assert.equal(restoredMsg, false);

  // Corrupt JSON and out-of-range fields recover safely
  store.set(OPTIONS_STORAGE_KEY, '{not valid json');
  assert.deepEqual(loadOptions(mockStorage), DEFAULT_OPTIONS);
  assert.deepEqual(
    sanitizeOptions({ sfxVol: 99, musVol: -5, screenSize: 42, messagesOn: 'nope', detail: 9, gamma: -2 }),
    { sfxVol: 15, musVol: 0, screenSize: 8, messagesOn: true, detail: 1, gamma: 0 } satisfies DoomOptions,
  );
});

console.log(`\nAll ${passed} tests passed!`);
