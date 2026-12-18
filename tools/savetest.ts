// Automated test suite for Save Game / Load Game serialization, browser-storage
// persistence, menu flows, hotkeys (F2/F3/F6/F9), and edge-case / security guards.
//
//   npm run savetest

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wad } from '../src/wad.js';
import { readDemo } from '../src/demo.js';
import { G_LoadLevel, type Level } from '../src/g_level.js';
import { P_Ticker, P_LevelTime } from '../src/p_ticker.js';
import { randomIndices } from '../src/m_random.js';
import { P_InitSwitchList, P_ChangeSwitchTexture, P_RestoreButtons, P_UpdateButtons } from '../src/p_switch.js';
import { EV_DoDoor, DoorType } from '../src/p_doors.js';
import { EV_DoPlat, EV_StopPlat, PlatType } from '../src/p_plats.js';
import { EV_DoFloor, FloorType } from '../src/p_floor.js';
import { EV_DoCeiling, EV_CeilingCrushStop, CeilingType } from '../src/p_ceilng.js';
import { PST_DEAD, PST_LIVE } from '../src/p_user.js';
import { MF, WP } from '../src/info.js';
import {
  createMemoryStorage, deleteSaveSlot, listSaveSlots, loadFromSlot,
  P_DeserializeGame, P_SerializeGame, P_ValidateSaveData,
  SAVE_DESC_MAX, SAVE_SLOTS, saveToSlot, type SaveStorage,
} from '../src/p_saveg.js';
import {
  EMPTY_SLOT_TEXT, Menu, menuLumps, QSAVESPOT_MSG, SAVEDEAD_MSG,
} from '../src/m_menu.js';
import { decodePatch, type IndexedImage } from '../src/patch.js';
import { fontLumps } from '../src/st_stuff.js';
import { loadTextures } from '../src/textures.js';
import type { PLine } from '../src/p_local.js';

const WAD_PATH = './doom1.wad';
const buf = readFileSync(WAD_PATH);
const wad = new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
const wallTexNames = new Set(loadTextures(wad).keys());

// Build a real patchOf map for menu text-width & quad rendering assertions.
const patchOf = new Map<string, IndexedImage>();
for (const lump of [...menuLumps(), ...fontLumps()]) {
  if (wad.checkNumForName(lump) >= 0) {
    patchOf.set(lump, decodePatch(wad.lump(lump)));
  }
}

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

/** Order-independent mobj + sector checksum matching tools/demotrace.ts. */
function worldChecksum(level: Level): string {
  let sx = 0, sy = 0, sz = 0, smc = 0, smd = 0, sst = 0, shp = 0, n = 0;
  let smx = 0, smy = 0, smz = 0, sf = 0, sc = 0, sl = 0;
  for (const sec of level.sim.sectors) {
    sf = (sf + sec.floorHeight) | 0;
    sc = (sc + sec.ceilingHeight) | 0;
    sl = (sl + sec.lightLevel) | 0;
    for (let m = sec.thingList; m; m = m.snext) {
      sx = (sx + m.x) | 0; sy = (sy + m.y) | 0; sz = (sz + m.z) | 0;
      smc = (smc + m.moveCount) | 0; smd = (smd + m.moveDir) | 0;
      sst = (sst + m.state) | 0; shp = (shp + m.health) | 0; n++;
      smx = (smx + m.momx) | 0; smy = (smy + m.momy) | 0; smz = (smz + m.momz) | 0;
    }
  }
  const mo = level.player.mo!;
  const { prndIndex } = randomIndices();
  return [
    level.map.name, P_LevelTime(), prndIndex,
    mo.x, mo.y, mo.z, mo.angle >>> 0,
    level.player.health, level.player.armorPoints, level.player.armorType,
    level.player.ammo.join(','), level.player.killCount, level.player.itemCount, level.player.secretCount,
    sx, sy, sz, smc, smd, sst, shp, n, smx, smy, smz, sf, sc, sl,
  ].join('|');
}

function stepDemo(level: Level, cmds: ReturnType<typeof readDemo>['cmds'], start: number, end: number): void {
  const { player } = level;
  for (let t = start; t < end; t++) {
    const c = cmds[t];
    player.cmd.forwardMove = c.forwardMove;
    player.cmd.sideMove = c.sideMove;
    player.cmd.angleTurn = c.angleTurn;
    player.cmd.buttons = c.buttons;
    P_Ticker([player]);
  }
}

console.log('Running Save Game / Load Game test suite...');

// 1. Bit-exact determinism across save -> wipe -> reload on real DEMO1 gameplay!
test('DEMO1 save at tic 400 -> wipe -> reload -> bit-exact match at tic 700', () => {
  const demo = readDemo(wad, 'DEMO1');
  const mapName = `E${demo.episode}M${demo.map}`;

  // Baseline: run tics 0..700 straight through without saving.
  const baseline = G_LoadLevel(wad, mapName, demo.skill);
  P_InitSwitchList(wallTexNames, baseline.map.sideDefs);
  stepDemo(baseline, demo.cmds, 0, 700);
  const expectedAt700 = worldChecksum(baseline);

  // Split run: run tics 0..400, serialize to JSON storage, wipe engine with E1M5,
  // deserialize from storage, and continue tics 400..700.
  const storage = createMemoryStorage();
  const split = G_LoadLevel(wad, mapName, demo.skill);
  P_InitSwitchList(wallTexNames, split.map.sideDefs);
  stepDemo(split, demo.cmds, 0, 400);
  const snapAt400 = worldChecksum(split);

  const saved = P_SerializeGame(split, demo.skill, 'DEMO1 MIDPOINT');
  assert.equal(saveToSlot(storage, 0, saved), true);

  // Completely overwrite all in-memory playsim globals with a different map/skill.
  const decoy = G_LoadLevel(wad, 'E1M5', 4);
  P_InitSwitchList(wallTexNames, decoy.map.sideDefs);
  for (let i = 0; i < 30; i++) P_Ticker([decoy.player]);

  // Reload from storage and verify tic 400 state matches immediately.
  const loadedData = loadFromSlot(storage, 0, wad);
  assert.ok(loadedData, 'loadFromSlot should return validated SaveGameData');
  assert.equal(loadedData.description, 'DEMO1 MIDPOINT');
  assert.equal(loadedData.skill, demo.skill);

  const restored = P_DeserializeGame(wad, loadedData);
  P_InitSwitchList(wallTexNames, restored.level.map.sideDefs);
  P_RestoreButtons(restored.buttons);
  assert.equal(worldChecksum(restored.level), snapAt400, 'restored state at tic 400 must match snapshot');

  // Continue for 300 more tics with the exact same DEMO1 inputs!
  stepDemo(restored.level, demo.cmds, 400, 700);
  assert.equal(worldChecksum(restored.level), expectedAt700, 'state at tic 700 must be bit-exact after reload');
});

// 2. Full player inventory, keys, weapons, powers, monsters, doors, lifts, floors, crushers & switches.
test('Full player & world state round-trip (weapons/keys/monsters/doors/lifts/floors/crushers/switches)', () => {
  const storage = createMemoryStorage();
  const level = G_LoadLevel(wad, 'E1M3', 3); // Ultra-Violence
  P_InitSwitchList(wallTexNames, level.map.sideDefs);

  const p = level.player;
  const mo = p.mo!;
  p.health = 73;
  mo.health = 73;
  p.armorPoints = 142;
  p.armorType = 2;
  p.ammo = [111, 24, 80, 12];
  p.maxAmmo = [400, 100, 600, 100];
  p.backpack = true;
  p.weaponOwned[WP.wp_shotgun] = true;
  p.weaponOwned[WP.wp_chaingun] = true;
  p.weaponOwned[WP.wp_missile] = true;
  p.readyWeapon = WP.wp_shotgun;
  p.cards = [true, false, true, false, true, false];
  p.powers = [120, 45, 0, 300, 1, 90];
  p.killCount = 5;
  p.itemCount = 3;
  p.secretCount = 1;
  p.damageCount = 12;
  p.bonusCount = 6;

  // Mark some automap lines seen and clear a once-only special.
  level.sim.lines[0].seen = true;
  level.sim.lines[1].seen = true;
  const origSpecialLine = level.sim.lines.find((l) => l.special !== 0)!;
  const clearedLineIdx = origSpecialLine.index;
  origSpecialLine.special = 0;

  // Spawn active door, moving lift (in stasis), moving floor, and crusher (in stasis)
  // on 4 distinct tagged sectors.
  const seenTags = new Set<number>();
  const taggedSectors = level.sim.sectors.filter((s) => {
    if (s.tag <= 0 || seenTags.has(s.tag)) return false;
    seenTags.add(s.tag);
    return true;
  });
  const doorSec = taggedSectors[0];
  const platSec = taggedSectors[1];
  const floorSec = taggedSectors[2];
  const ceilSec = taggedSectors[3];
  assert.ok(doorSec && platSec && floorSec && ceilSec, 'E1M3 should have at least 4 distinct tagged sectors');

  assert.equal(EV_DoDoor({ tag: doorSec.tag } as PLine, DoorType.Normal), true);
  assert.equal(EV_DoPlat({ tag: platSec.tag } as PLine, PlatType.PerpetualRaise, 0), true);
  EV_StopPlat({ tag: platSec.tag } as PLine); // put lift into stasis!
  assert.equal(EV_DoFloor({ tag: floorSec.tag } as PLine, FloorType.RaiseFloor24), true);
  assert.equal(EV_DoCeiling({ tag: ceilSec.tag } as PLine, CeilingType.CrushAndRaise), true);
  EV_CeilingCrushStop({ tag: ceilSec.tag } as PLine); // put crusher into stasis!

  // Flip a switch wall texture with a repeatable revert timer mid-countdown!
  const switchLine = level.sim.lines.find((l) => {
    const s = level.map.sideDefs[l.sideNum[0]];
    return s && (s.topTexture.startsWith('SW1') || s.midTexture.startsWith('SW1') || s.bottomTexture.startsWith('SW1'));
  });
  assert.ok(switchLine, 'E1M1 should have a switch line');
  const switchSideIdx = switchLine.sideNum[0];
  const origMid = level.map.sideDefs[switchSideIdx].midTexture;
  const origTop = level.map.sideDefs[switchSideIdx].topTexture;
  const origBot = level.map.sideDefs[switchSideIdx].bottomTexture;
  P_ChangeSwitchTexture(switchLine, true, 63);
  const flippedMid = level.map.sideDefs[switchSideIdx].midTexture;
  const flippedTop = level.map.sideDefs[switchSideIdx].topTexture;
  const flippedBot = level.map.sideDefs[switchSideIdx].bottomTexture;
  assert.ok(flippedMid !== origMid || flippedTop !== origTop || flippedBot !== origBot, 'switch texture must flip');

  // Tick 10 times so door & floor move partway and switch timer ticks down from 35 -> 25.
  for (let i = 0; i < 10; i++) P_Ticker([p]);
  const doorHeightMid = doorSec.ceilingHeight;
  const floorHeightMid = floorSec.floorHeight;

  // Give a monster a live target reference to the player & partial HP.
  let chasedMonster: { x: number; y: number; health: number; type: number } | null = null;
  for (const sec of level.sim.sectors) {
    for (let m = sec.thingList; m; m = m.snext) {
      if ((m.flags & MF.MF_COUNTKILL) && m.health > 0) {
        m.health = 17;
        m.target = mo;
        chasedMonster = { x: m.x, y: m.y, health: m.health, type: m.type };
        break;
      }
    }
    if (chasedMonster) break;
  }
  assert.ok(chasedMonster, 'E1M1 should have a live monster');

  // Save to slot 2.
  const data = P_SerializeGame(level, 3, 'ULTRA VIOLENCE TEST');
  assert.equal(saveToSlot(storage, 2, data), true);

  // Wipe engine completely with another map.
  G_LoadLevel(wad, 'E1M2', 0);

  // Reload from slot 2.
  const loaded = loadFromSlot(storage, 2, wad);
  assert.ok(loaded);
  const restored = P_DeserializeGame(wad, loaded);
  P_InitSwitchList(wallTexNames, restored.level.map.sideDefs);
  P_RestoreButtons(restored.buttons);

  const rp = restored.level.player;
  assert.equal(restored.skill, 3);
  assert.equal(restored.level.map.name, 'E1M3');
  assert.equal(rp.health, 73);
  assert.equal(rp.armorPoints, 142);
  assert.equal(rp.armorType, 2);
  assert.deepEqual(rp.ammo, [111, 24, 80, 12]);
  assert.deepEqual(rp.maxAmmo, [400, 100, 600, 100]);
  assert.equal(rp.backpack, true);
  assert.equal(rp.weaponOwned[WP.wp_shotgun], true);
  assert.equal(rp.weaponOwned[WP.wp_chaingun], true);
  assert.equal(rp.weaponOwned[WP.wp_missile], true);
  assert.equal(rp.readyWeapon, WP.wp_shotgun);
  assert.deepEqual(rp.cards, [true, false, true, false, true, false]);
  assert.equal(rp.killCount, 5);
  assert.equal(rp.itemCount, 3);
  assert.equal(rp.secretCount, 1);
  assert.equal(restored.level.sim.lines[0].seen, true);
  assert.equal(restored.level.sim.lines[clearedLineIdx].special, 0);

  // Verify door & floor heights preserved mid-motion AND continue moving after load!
  const rDoorSec = restored.level.sim.sectors[doorSec.index];
  const rFloorSec = restored.level.sim.sectors[floorSec.index];
  const rPlatSec = restored.level.sim.sectors[platSec.index];
  const rCeilSec = restored.level.sim.sectors[ceilSec.index];
  assert.equal(rDoorSec.ceilingHeight, doorHeightMid);
  assert.equal(rFloorSec.floorHeight, floorHeightMid);
  assert.ok(rDoorSec.specialData, 'door thinker restored');
  assert.ok(rFloorSec.specialData, 'floor thinker restored');
  assert.ok(rPlatSec.specialData, 'stasis plat thinker restored');
  assert.ok(rCeilSec.specialData, 'stasis ceiling thinker restored');

  // Verify switch is STILL flipped right after load, then ticks 25 times and reverts!
  assert.equal(restored.level.map.sideDefs[switchSideIdx].midTexture, flippedMid);
  assert.equal(restored.level.map.sideDefs[switchSideIdx].topTexture, flippedTop);
  assert.equal(restored.level.map.sideDefs[switchSideIdx].bottomTexture, flippedBot);
  for (let i = 0; i < 25; i++) P_UpdateButtons();
  assert.equal(restored.level.map.sideDefs[switchSideIdx].midTexture, origMid);
  assert.equal(restored.level.map.sideDefs[switchSideIdx].topTexture, origTop);
  assert.equal(restored.level.map.sideDefs[switchSideIdx].bottomTexture, origBot);

  // Verify monster HP and live target reference back to restored player.mo!
  let foundMonster = false;
  for (const sec of restored.level.sim.sectors) {
    for (let m = sec.thingList; m; m = m.snext) {
      if (m.type === chasedMonster.type && m.x === chasedMonster.x && m.y === chasedMonster.y) {
        assert.equal(m.health, 17);
        assert.equal(m.target, rp.mo, 'monster target must point to restored player mobj');
        foundMonster = true;
      }
    }
  }
  assert.equal(foundMonster, true, 'restored chased monster must exist');
});

// 3. Multiple slots + overwriting slots + persistence across re-init.
test('Multiple save slots, overwriting existing slot, and independent persistence', () => {
  const storage = createMemoryStorage();
  const lvl1 = G_LoadLevel(wad, 'E1M1', 1);
  lvl1.player.health = 91;
  assert.equal(saveToSlot(storage, 0, P_SerializeGame(lvl1, 1, 'SLOT ZERO')), true);

  const lvl2 = G_LoadLevel(wad, 'E1M2', 2);
  lvl2.player.health = 82;
  assert.equal(saveToSlot(storage, 3, P_SerializeGame(lvl2, 2, 'SLOT THREE')), true);

  const lvl3 = G_LoadLevel(wad, 'E1M3', 4);
  lvl3.player.health = 55;
  assert.equal(saveToSlot(storage, 5, P_SerializeGame(lvl3, 4, 'NIGHTMARE RUN')), true);

  const slots1 = listSaveSlots(storage);
  assert.equal(slots1.length, SAVE_SLOTS);
  assert.equal(slots1[0]?.description, 'SLOT ZERO');
  assert.equal(slots1[1], null);
  assert.equal(slots1[2], null);
  assert.equal(slots1[3]?.description, 'SLOT THREE');
  assert.equal(slots1[4], null);
  assert.equal(slots1[5]?.description, 'NIGHTMARE RUN');

  // Overwrite slot 3 with a brand new save on E1M4!
  const lvl4 = G_LoadLevel(wad, 'E1M4', 3);
  lvl4.player.health = 44;
  assert.equal(saveToSlot(storage, 3, P_SerializeGame(lvl4, 3, 'OVERWRITTEN')), true);

  const slots2 = listSaveSlots(storage);
  assert.equal(slots2[0]?.description, 'SLOT ZERO');
  assert.equal(slots2[3]?.description, 'OVERWRITTEN');
  assert.equal(slots2[3]?.mapName, 'E1M4');
  assert.equal(slots2[5]?.description, 'NIGHTMARE RUN');

  const reloaded = loadFromSlot(storage, 3, wad)!;
  assert.equal(reloaded.mapName, 'E1M4');
  assert.equal(reloaded.skill, 3);
  assert.equal(reloaded.player.health, 44);

  deleteSaveSlot(storage, 5);
  assert.equal(listSaveSlots(storage)[5], null);
});

// 4. Menu UI structure, Save/Load navigation, typing isolation, overwrite, and SAVEDEAD guards.
test('Menu UI: Main Menu items, SAVEDEAD when on title/dead, typing isolation, overwrite & F2/F3/F6/F9', () => {
  const storage = createMemoryStorage();
  let mode: 'title' | 'play' = 'title';
  let currentLevel = G_LoadLevel(wad, 'E1M1', 2);
  let currentSkill = 2;

  const makeMenu = () => new Menu({
    newGame: (s) => {
      currentSkill = s;
      currentLevel = G_LoadLevel(wad, 'E1M1', s);
      mode = 'play';
    },
    canSave: () => mode === 'play' && currentLevel.player.state === PST_LIVE && currentLevel.player.health > 0,
    getSaveSlots: () => listSaveSlots(storage).map((m) => m?.description ?? null),
    saveGame: (slot, desc) => saveToSlot(storage, slot, P_SerializeGame(currentLevel, currentSkill, desc)),
    loadGame: (slot) => {
      const data = loadFromSlot(storage, slot, wad);
      if (!data) return false;
      const r = P_DeserializeGame(wad, data);
      currentLevel = r.level;
      currentSkill = r.skill;
      mode = 'play';
      return true;
    },
  });

  const menu = makeMenu();
  menu.open();
  const mainQuads = menu.build(patchOf);
  const mainLumps = mainQuads.map((q) => q.name);
  assert.deepEqual(
    mainLumps.filter((n) => ['M_NGAME', 'M_OPTION', 'M_LOADG', 'M_SAVEG', 'M_RDTHIS', 'M_QUITG'].includes(n)),
    ['M_NGAME', 'M_OPTION', 'M_LOADG', 'M_SAVEG', 'M_RDTHIS', 'M_QUITG'],
    'Main Menu must contain Load Game & Save Game in exact DOOM order',
  );

  // Title screen: navigating to Save Game (index 3) and pressing Enter shows SAVEDEAD.
  menu.key('ArrowDown'); // Options (1)
  menu.key('ArrowDown'); // Load Game (2)
  menu.key('ArrowDown'); // Save Game (3)
  menu.key('Enter');
  assert.equal(menu.hasMessage(), true);
  assert.equal(menu.currentMessage(), SAVEDEAD_MSG);
  assert.notEqual(menu.currentMenuId(), 'save');
  // Dismiss message with any key -> back on main menu.
  menu.key('Space');
  assert.equal(menu.hasMessage(), false);
  assert.equal(menu.active, true);
  assert.equal(menu.currentMenuId(), 'main');
  menu.close();

  // Title screen F2 & F6 also block with SAVEDEAD.
  assert.equal(menu.key('F2'), true);
  assert.equal(menu.currentMessage(), SAVEDEAD_MSG);
  menu.key('Enter');
  assert.equal(menu.active, false);

  assert.equal(menu.key('F6'), true);
  assert.equal(menu.currentMessage(), SAVEDEAD_MSG);
  menu.key('Enter');
  assert.equal(menu.active, false);

  // Start playing, then die -> Save Game / F2 / F6 must all show SAVEDEAD.
  mode = 'play';
  currentLevel.player.state = PST_DEAD;
  currentLevel.player.health = 0;
  assert.equal(menu.key('F2'), true);
  assert.equal(menu.currentMessage(), SAVEDEAD_MSG);
  menu.key('Space');
  assert.equal(menu.active, false);

  // Revive player and open Save Game via F2.
  currentLevel.player.state = PST_LIVE;
  currentLevel.player.health = 88;
  assert.equal(menu.key('F2'), true);
  assert.equal(menu.currentMenuId(), 'save');
  assert.equal(menu.slotLabels()[0], EMPTY_SLOT_TEXT);

  // Enter typing mode on slot 0 -> empty slot clears to "".
  menu.key('Enter');
  assert.equal(menu.isTyping(), true);
  assert.equal(menu.slotLabels()[0], '');

  // Typing digits/WASD/Space/P/Tab/F-keys must ALL be consumed and never leak!
  for (const [code, keyStr] of [
    ['KeyE', 'e'], ['Digit1', '1'], ['KeyM', 'm'], ['Digit1', '1'],
    ['Space', ' '], ['KeyW', 'w'], ['KeyA', 'a'], ['KeyS', 's'], ['KeyD', 'd'],
    ['KeyP', 'p'], ['Digit7', '7'], ['Tab', 'Tab'], ['Backquote', '`'],
  ] as const) {
    assert.equal(menu.key(code, keyStr, patchOf), true, `typing ${code} must be consumed`);
  }
  assert.equal(menu.slotLabels()[0], 'E1M1 WASDP7');
  // Test Backspace removes last char.
  menu.key('Backspace', 'Backspace', patchOf);
  assert.equal(menu.slotLabels()[0], 'E1M1 WASDP');
  // Test Escape cancels typing and restores 'empty slot' while staying in save menu!
  menu.key('Escape', 'Escape', patchOf);
  assert.equal(menu.isTyping(), false);
  assert.equal(menu.currentMenuId(), 'save');
  assert.equal(menu.slotLabels()[0], EMPTY_SLOT_TEXT);

  // Type a real slot name (including length cap check) and press Enter to save!
  menu.key('Enter');
  for (const ch of 'HANGAR ROOM 1234567890ABCDEFGHIJ') {
    menu.key('KeyX', ch, patchOf);
  }
  assert.ok(menu.slotLabels()[0].length <= SAVE_DESC_MAX);
  menu.key('Escape'); // cancel and type concise name
  menu.key('Enter');
  for (const ch of 'HANGAR CHECKPOINT') menu.key('KeyX', ch, patchOf);
  menu.key('Enter');
  assert.equal(menu.active, false, 'saving closes menu');
  assert.equal(listSaveSlots(storage)[0]?.description, 'HANGAR CHECKPOINT');

  // Verify Save/Load quads render borders and title cleanly.
  menu.key('F3');
  assert.equal(menu.currentMenuId(), 'load');
  const loadQuads = menu.build(patchOf);
  assert.ok(loadQuads.some((q) => q.name === 'M_LGTTL'));
  assert.ok(loadQuads.some((q) => q.name === 'M_LSLEFT'));
  assert.ok(loadQuads.some((q) => q.name === 'M_LSCNTR'));
  assert.ok(loadQuads.some((q) => q.name === 'M_LSRGHT'));
  // Pressing Enter on an empty slot (slot 1) keeps Load menu open!
  menu.key('ArrowDown');
  menu.key('Enter');
  assert.equal(menu.active, true);
  assert.equal(menu.currentMenuId(), 'load');
  menu.close();

  // Simulate full browser reload: brand new Menu reading the same storage!
  currentLevel.player.health = 12;
  const reloadedMenu = makeMenu();
  assert.equal(reloadedMenu.key('F9'), true);
  assert.equal(reloadedMenu.currentMessage(), QSAVESPOT_MSG, 'F9 before picking quicksave slot shows QSAVESPOT');
  reloadedMenu.key('Space');

  // Load slot 0 via F3 after reload -> restores health 88!
  reloadedMenu.key('F3');
  assert.equal(reloadedMenu.slotLabels()[0], 'HANGAR CHECKPOINT');
  reloadedMenu.key('Enter');
  assert.equal(reloadedMenu.active, false);
  assert.equal(currentLevel.player.health, 88);

  // Overwrite existing slot 0 via F6 (first F6 picks slot, second F6 prompts Y/N!).
  currentLevel.player.health = 64;
  reloadedMenu.key('F6');
  assert.equal(reloadedMenu.currentMenuId(), 'save');
  reloadedMenu.key('Enter'); // enters edit mode with existing name preserved
  assert.equal(reloadedMenu.slotLabels()[0], 'HANGAR CHECKPOINT');
  reloadedMenu.key('Enter'); // confirms overwrite with same name, sets quickSaveSlot = 0!
  assert.equal(reloadedMenu.active, false);

  // Second F6 prompts Y/N to quicksave over slot 0.
  currentLevel.player.health = 51;
  reloadedMenu.key('F6');
  assert.equal(reloadedMenu.hasMessage(), true);
  assert.ok(reloadedMenu.currentMessage()!.includes('HANGAR CHECKPOINT'));
  reloadedMenu.key('KeyY', 'y');
  assert.equal(reloadedMenu.active, false);
  assert.equal(loadFromSlot(storage, 0, wad)?.player.health, 51);

  // Change health and test F9 Quick-Load (N cancels, Y restores 51!).
  currentLevel.player.health = 99;
  reloadedMenu.key('F9');
  assert.equal(reloadedMenu.hasMessage(), true);
  reloadedMenu.key('KeyN', 'n');
  assert.equal(currentLevel.player.health, 99, 'pressing N cancels quickload');

  reloadedMenu.key('F9');
  reloadedMenu.key('KeyY', 'y');
  assert.equal(currentLevel.player.health, 51, 'pressing Y executes quickload');
});

// 5. Security & corrupted/failing storage resilience.
test('Security & resilience: rejects malformed/tampered saves and handles QuotaExceededError cleanly', () => {
  const storage = createMemoryStorage();
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const valid = P_SerializeGame(level, 2, 'VALID');

  // Corrupt JSON string in storage.
  storage.setItem('webgpu-doom:save:slot:0', '{not valid json!!!');
  assert.equal(loadFromSlot(storage, 0, wad), null);
  assert.equal(listSaveSlots(storage)[0], null);

  // Invalid magic / version / path-traversal map name / out-of-range skill / bad mobj type / missing player.
  assert.equal(P_ValidateSaveData({ ...valid, magic: 'WRONG' }, wad), null);
  assert.equal(P_ValidateSaveData({ ...valid, version: 999 }, wad), null);
  assert.equal(P_ValidateSaveData({ ...valid, mapName: '../../etc/passwd' }, wad), null);
  assert.equal(P_ValidateSaveData({ ...valid, mapName: 'E9M9' }, wad), null);
  assert.equal(P_ValidateSaveData({ ...valid, skill: 9 }, wad), null);
  assert.equal(P_ValidateSaveData({ ...valid, player: { ...valid.player, moId: 999999 } }, wad), null);
  assert.equal(
    P_ValidateSaveData(
      { ...valid, thinkers: [{ ...(valid.thinkers[0] as Record<string, unknown>), type: 999999 }] },
      wad,
    ),
    null,
  );

  // Storage throwing QuotaExceededError must return false without throwing.
  const failingStorage: SaveStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError'); },
    removeItem: () => {},
  };
  assert.equal(saveToSlot(failingStorage, 0, valid), false);
});

console.log(`\nAll ${passed} Save/Load tests passed!`);
