import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  buildStatusBar,
  calcPainLevel,
  createStatusBar,
  statusBarLumps,
  ST_EVILGRINCOUNT,
  ST_MUCHPAIN,
  ST_OUCHCOUNT,
  ST_RAMPAGEDELAY,
  ST_STRAIGHTFACECOUNT,
  ST_TURNCOUNT,
} from '../src/st_stuff.js';
import { WP } from '../src/info.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { ANG90, ANG180 } from '../src/r_point.js';
import { M_ClearRandom, pRandomCount, randomIndices } from '../src/m_random.js';
import { Wad } from '../src/wad.js';
import { readDemo } from '../src/demo.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import type { PMobj, PPlayer } from '../src/p_local.js';

function makeMobj(x: number, y: number, angle = 0): PMobj {
  return {
    x: x * FRACUNIT,
    y: y * FRACUNIT,
    z: 0,
    angle: angle >>> 0,
    momx: 0,
    momy: 0,
    momz: 0,
    radius: 16 * FRACUNIT,
    height: 56 * FRACUNIT,
    floorZ: 0,
    ceilingZ: 128 * FRACUNIT,
    type: 0,
    state: 0,
    tics: 0,
    sprite: 0,
    frame: 0,
    flags: 0,
    health: 100,
    subSector: 0,
    player: null,
    removed: false,
    target: null,
    tracer: null,
    lastLook: 0,
    reactionTime: 0,
    threshold: 0,
    moveDir: 0,
    moveCount: 0,
    bnext: null,
    bprev: null,
    snext: null,
    sprev: null,
    sector: null,
    blockIndex: -1,
  };
}

function makePlayer(overrides: Partial<PPlayer> = {}): PPlayer {
  const mo = makeMobj(0, 0, 0);
  const player: PPlayer = {
    mo,
    message: '',
    viewZ: 41 * FRACUNIT,
    viewHeight: 41 * FRACUNIT,
    deltaViewHeight: 0,
    bob: 0,
    health: 100,
    state: 0,
    armorPoints: 0,
    armorType: 0,
    ammo: [50, 0, 0, 0],
    maxAmmo: [200, 50, 300, 50],
    weaponOwned: Array.from({ length: 9 }, (_, i) => i === WP.wp_fist || i === WP.wp_pistol),
    readyWeapon: WP.wp_pistol,
    pendingWeapon: -1,
    cards: [false, false, false, false, false, false],
    powers: [0, 0, 0, 0, 0, 0],
    attacker: null,
    damageCount: 0,
    bonusCount: 0,
    killCount: 0,
    itemCount: 0,
    secretCount: 0,
    attackDown: false,
    backpack: false,
    cheatGod: false,
    cheatNoClip: false,
    psprites: [
      { state: 0, tics: 0, sx: 0, sy: 0 },
      { state: 0, tics: 0, sx: 0, sy: 0 },
    ],
    extraLight: 0,
    cmd: { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 },
    refire: 0,
    useDown: false,
    ...overrides,
  };
  if (player.mo) player.mo.player = player;
  return player;
}

function seqRng(values: number[]): () => number {
  let idx = 0;
  return () => values[idx++ % values.length];
}

test('calcPainLevel matches exact vanilla ST_calcPainOffset bucket boundaries', () => {
  const expected: [number, number][] = [
    [200, 0],
    [100, 0],
    [80, 0],
    [79, 1],
    [60, 1],
    [59, 2],
    [40, 2],
    [39, 3],
    [20, 3],
    [19, 4],
    [1, 4],
    [0, 4],
    [-15, 4],
  ];
  for (const [health, tier] of expected) {
    assert.equal(calcPainLevel(health), tier, `health=${health} should map to pain tier ${tier}`);
  }
});

test('statusBarLumps includes all 42 faces, ARMS yellow/grey digits, keys, and STTMINUS', () => {
  const lumps = new Set(statusBarLumps());
  assert.ok(lumps.has('STTMINUS'));
  assert.ok(lumps.has('STFGOD0'));
  assert.ok(lumps.has('STFDEAD0'));
  for (let p = 0; p < 5; p++) {
    assert.ok(lumps.has(`STFST${p}0`));
    assert.ok(lumps.has(`STFST${p}1`));
    assert.ok(lumps.has(`STFST${p}2`));
    assert.ok(lumps.has(`STFTR${p}0`));
    assert.ok(lumps.has(`STFTL${p}0`));
    assert.ok(lumps.has(`STFOUCH${p}`));
    assert.ok(lumps.has(`STFEVL${p}`));
    assert.ok(lumps.has(`STFKILL${p}`));
  }
  for (let d = 2; d <= 7; d++) {
    assert.ok(lumps.has(`STYSNUM${d}`));
    assert.ok(lumps.has(`STGNUM${d}`));
  }
  for (let k = 0; k < 6; k++) {
    assert.ok(lumps.has(`STKEYS${k}`));
  }
});

test('mugshot dead state STFDEAD0 overrides all other states and recovers on revive', () => {
  const player = makePlayer({ cheatGod: true });
  player.powers[0] = 1050;
  const st = createStatusBar({ random: () => 1 });
  st.reset(player);
  st.tick(player);
  assert.equal(st.faceLump(), 'STFGOD0');

  // Even during evil grin, death takes top priority.
  player.weaponOwned[WP.wp_shotgun] = true;
  player.bonusCount = 6;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFEVL0');

  player.health = 0;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFDEAD0');
  st.tick(player);
  assert.equal(st.faceLump(), 'STFDEAD0');

  // Negative health also displays STFDEAD0.
  player.health = -50;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFDEAD0');

  // Reviving returns to live face (and god face on the next tic).
  player.health = 100;
  player.bonusCount = 0;
  st.tick(player);
  assert.notEqual(st.faceLump(), 'STFDEAD0');
  st.tick(player);
  assert.equal(st.faceLump(), 'STFGOD0');
});

test('mugshot god face STFGOD0 activates for both cheatGod and pw_invulnerability', () => {
  const player = makePlayer();
  const st = createStatusBar({ random: () => 1 });
  st.reset(player);

  st.tick(player);
  assert.equal(st.faceLump(), 'STFST01');

  // IDDQD cheatGod -> immediate STFGOD0.
  player.cheatGod = true;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFGOD0');
  st.tick(player);
  assert.equal(st.faceLump(), 'STFGOD0');

  // Turning off cheatGod -> immediately reverts to normal face.
  player.cheatGod = false;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST01');

  // Invulnerability sphere (powers[0] > 0) -> immediate STFGOD0.
  player.powers[0] = 3;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFGOD0');
  player.powers[0] = 1;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFGOD0');
  player.powers[0] = 0;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST01');
});

test('mugshot idle glances cycle every ST_STRAIGHTFACECOUNT (17) tics without touching P_Random', () => {
  M_ClearRandom();
  const prndBefore = pRandomCount();
  const idxBefore = randomIndices().prndIndex;

  // Values chosen at tics 0, 17, 34 -> 0 (left), 2 (right), 1 (center).
  const draws = new Array<number>(60).fill(1);
  draws[0] = 0;
  draws[17] = 2;
  draws[34] = 1;

  const player = makePlayer({ health: 60 }); // pain tier 1 (60..79)
  const st = createStatusBar({ random: seqRng(draws) });
  st.reset(player);

  st.tick(player); // tic 0
  assert.equal(st.faceLump(), 'STFST10');
  for (let t = 1; t < ST_STRAIGHTFACECOUNT; t++) {
    st.tick(player);
    assert.equal(st.faceLump(), 'STFST10', `should hold glance through tic ${t}`);
  }

  st.tick(player); // tic 17
  assert.equal(st.faceLump(), 'STFST12');
  for (let t = 1; t < ST_STRAIGHTFACECOUNT; t++) {
    st.tick(player);
    assert.equal(st.faceLump(), 'STFST12');
  }

  st.tick(player); // tic 34
  assert.equal(st.faceLump(), 'STFST11');

  // Also verify default M_Random() status bar never touches P_Random().
  const defaultSt = createStatusBar();
  defaultSt.reset(player);
  const seen = new Set<string>();
  for (let t = 0; t < 300; t++) {
    defaultSt.tick(player);
    seen.add(defaultSt.faceLump());
  }
  assert.ok(seen.has('STFST10') && seen.has('STFST11') && seen.has('STFST12'),
    `expected all 3 idle glance directions, saw ${[...seen].join(', ')}`);
  assert.equal(pRandomCount(), prndBefore);
  assert.equal(randomIndices().prndIndex, idxBefore);
});

test('mugshot evil grin STFEVL triggers for 70 tics on new weapon pickup only', () => {
  const player = makePlayer({ health: 59 }); // pain tier 2
  const st = createStatusBar({ random: () => 1 });
  st.reset(player);
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST21');

  // Non-weapon bonus does NOT trigger evil grin.
  player.bonusCount = 6;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST21');

  // Picking up a newly owned weapon (shotgun) triggers STFEVL2 for ST_EVILGRINCOUNT (70) tics.
  player.weaponOwned[WP.wp_shotgun] = true;
  player.bonusCount = 6;
  st.tick(player); // tic 0 of grin
  assert.equal(st.faceLump(), 'STFEVL2');
  player.bonusCount = 0;

  for (let t = 1; t < ST_EVILGRINCOUNT; t++) {
    st.tick(player);
    assert.equal(st.faceLump(), 'STFEVL2', `evil grin should hold on tic ${t}`);
  }
  // Tic 70: grin expires back to straight face.
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST21');

  // Picking up another shotgun (already owned) does NOT re-trigger evil grin.
  player.bonusCount = 6;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST21');

  // Resetting for a new level with carried weapons does NOT trigger evil grin on bonus pickup.
  player.weaponOwned[WP.wp_chaingun] = true;
  st.reset(player);
  player.bonusCount = 6;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST21');
});

test('mugshot directional damage turns toward left/right attacker, frontal/self shows STFKILL', () => {
  // Player facing East (angle = 0) at origin (0, 0).
  const cases: { name: string; playerAngle: number; ax: number; ay: number; expected: string }[] = [
    { name: 'facing East, attacker North (left)', playerAngle: 0, ax: 0, ay: 100, expected: 'STFTL00' },
    { name: 'facing East, attacker South (right)', playerAngle: 0, ax: 0, ay: -100, expected: 'STFTR00' },
    { name: 'facing East, attacker straight East (head-on)', playerAngle: 0, ax: 100, ay: 0, expected: 'STFKILL0' },
    { name: 'facing East, attacker slightly front-left (+15 deg)', playerAngle: 0, ax: 100, ay: 25, expected: 'STFKILL0' },
    { name: 'facing East, attacker slightly front-right (-15 deg across 0-wrap)', playerAngle: 0, ax: 100, ay: -25, expected: 'STFKILL0' },
    { name: 'facing North, attacker West (left)', playerAngle: ANG90, ax: -100, ay: 0, expected: 'STFTL00' },
    { name: 'facing North, attacker East (right)', playerAngle: ANG90, ax: 100, ay: 0, expected: 'STFTR00' },
    { name: 'facing West, attacker North (right)', playerAngle: ANG180, ax: 0, ay: 100, expected: 'STFTR00' },
    { name: 'facing West, attacker South (left)', playerAngle: ANG180, ax: 0, ay: -100, expected: 'STFTL00' },
  ];

  for (const tc of cases) {
    const player = makePlayer({ health: 100 });
    player.mo!.angle = tc.playerAngle >>> 0;
    const st = createStatusBar({ random: () => 1 });
    st.reset(player);
    st.tick(player);

    player.health = 90; // 10 damage (<= 20, pain tier 0)
    player.damageCount = 10;
    player.attacker = makeMobj(tc.ax, tc.ay);
    st.tick(player);
    assert.equal(st.faceLump(), tc.expected, tc.name);

    // Holds for ST_TURNCOUNT (35 tics) once damageCount hits 0.
    player.damageCount = 0;
    for (let t = 1; t < ST_TURNCOUNT; t++) {
      st.tick(player);
      assert.equal(st.faceLump(), tc.expected, `${tc.name} hold tic ${t}`);
    }
    st.tick(player);
    assert.equal(st.faceLump(), 'STFST01', `${tc.name} should return to idle after ST_TURNCOUNT`);
  }

  // Self / floor damage (attacker = null or attacker = player.mo) -> STFKILL.
  for (const selfMode of ['null', 'self'] as const) {
    const player = makePlayer({ health: 80 });
    const st = createStatusBar({ random: () => 1 });
    st.reset(player);
    st.tick(player);

    player.health = 70; // drops into pain tier 1 (60..79)
    player.damageCount = 10;
    player.attacker = selfMode === 'null' ? null : player.mo;
    st.tick(player);
    assert.equal(st.faceLump(), 'STFKILL1', `selfMode=${selfMode}`);
  }
});

test('mugshot heavy hit (>20 HP) shows STFOUCH and persists across decaying damageCount tics', () => {
  // Exact boundary: 20 damage does NOT trigger STFOUCH.
  {
    const player = makePlayer({ health: 100 });
    const st = createStatusBar({ random: () => 1 });
    st.reset(player);
    st.tick(player);

    player.health = 100 - ST_MUCHPAIN; // 80 HP (delta = 20, NOT > 20)
    player.damageCount = ST_MUCHPAIN;
    player.attacker = makeMobj(0, 100); // to the left
    st.tick(player);
    assert.equal(st.faceLump(), 'STFTL00');
  }

  // Heavy external hit: 21 damage (>20) triggers STFOUCH1 and holds through decaying damageCount!
  {
    const player = makePlayer({ health: 100 });
    const st = createStatusBar({ random: () => 1 });
    st.reset(player);
    st.tick(player);

    player.health = 79; // delta = 21 > 20, pain tier 1
    player.damageCount = 21;
    player.attacker = makeMobj(0, 100);
    st.tick(player);
    assert.equal(st.faceLump(), 'STFOUCH1');

    // Simulate P_PlayerThink decrementing damageCount each tic: STFOUCH must NOT be overwritten on tic 1!
    for (let t = 1; t < ST_OUCHCOUNT; t++) {
      if (player.damageCount > 0) player.damageCount--;
      st.tick(player);
      assert.equal(st.faceLump(), 'STFOUCH1', `STFOUCH1 should persist at tic ${t}`);
    }
    st.tick(player);
    assert.equal(st.faceLump(), 'STFST11');
  }

  // Heavy self/floor hit (>20 damage, no attacker) also triggers STFOUCH and persists.
  {
    const player = makePlayer({ health: 60 });
    const st = createStatusBar({ random: () => 1 });
    st.reset(player);
    st.tick(player);

    player.health = 35; // delta = 25 > 20, pain tier 3 (20..39)
    player.damageCount = 25;
    player.attacker = null;
    st.tick(player);
    assert.equal(st.faceLump(), 'STFOUCH3');

    player.damageCount = 24;
    st.tick(player);
    assert.equal(st.faceLump(), 'STFOUCH3');
  }
});

test('mugshot rampage STFKILL triggers after 70 tics of sustained firing and clears on release', () => {
  const player = makePlayer({ health: 39 }); // pain tier 3
  const st = createStatusBar({ random: () => 1 });
  st.reset(player);

  // Brief burst (<70 tics) must NOT trigger rampage.
  player.attackDown = true;
  for (let t = 0; t < 40; t++) {
    st.tick(player);
    assert.equal(st.faceLump(), 'STFST31');
  }
  // Release resets the rampage counter.
  player.attackDown = false;
  st.tick(player);

  // Now hold continuously: tic 0 loads ST_RAMPAGEDELAY (70), tics 1..69 count down 69..1,
  // tic 70 hits 0 and switches to STFKILL3!
  player.attackDown = true;
  for (let t = 0; t < ST_RAMPAGEDELAY; t++) {
    st.tick(player);
    assert.equal(st.faceLump(), 'STFST31', `should not rampage yet at tic ${t}`);
  }
  st.tick(player); // tic 70
  assert.equal(st.faceLump(), 'STFKILL3');
  st.tick(player); // tic 71: stays in rampage
  assert.equal(st.faceLump(), 'STFKILL3');

  // Releasing attack immediately exits rampage on the next tic.
  player.attackDown = false;
  st.tick(player);
  assert.equal(st.faceLump(), 'STFST31');
});

test('ARMS panel draws yellow STYSNUM for owned weapons and grey STGNUM for unowned weapons', () => {
  // Default loadout: only fist (0) and pistol (1) owned -> slot 2 yellow, slots 3..7 grey.
  const defPlayer = makePlayer();
  const defQuads = buildStatusBar(defPlayer);
  const defArms = defQuads.filter((q) => /^ST(YS|G)NUM[2-7]$/.test(q.name) && (q.y === 172 || q.y === 182));
  assert.deepEqual(
    defArms.map((q) => ({ name: q.name, x: q.x, y: q.y })),
    [
      { name: 'STYSNUM2', x: 111, y: 172 },
      { name: 'STGNUM3', x: 123, y: 172 },
      { name: 'STGNUM4', x: 135, y: 172 },
      { name: 'STGNUM5', x: 111, y: 182 },
      { name: 'STGNUM6', x: 123, y: 182 },
      { name: 'STGNUM7', x: 135, y: 182 },
    ],
  );

  // Partial loadout: pistol + shotgun + rocket launcher.
  const midPlayer = makePlayer();
  midPlayer.weaponOwned[WP.wp_shotgun] = true;
  midPlayer.weaponOwned[WP.wp_missile] = true;
  const midArms = buildStatusBar(midPlayer)
    .filter((q) => /^ST(YS|G)NUM[2-7]$/.test(q.name) && (q.y === 172 || q.y === 182))
    .map((q) => q.name);
  assert.deepEqual(midArms, ['STYSNUM2', 'STYSNUM3', 'STGNUM4', 'STYSNUM5', 'STGNUM6', 'STGNUM7']);

  // Full loadout (IDKFA): all 6 slots yellow STYSNUM2..7.
  const kfaPlayer = makePlayer();
  for (let i = 0; i < 8; i++) kfaPlayer.weaponOwned[i] = true;
  const kfaArms = buildStatusBar(kfaPlayer)
    .filter((q) => /^ST(YS|G)NUM[2-7]$/.test(q.name) && (q.y === 172 || q.y === 182))
    .map((q) => q.name);
  assert.deepEqual(kfaArms, ['STYSNUM2', 'STYSNUM3', 'STYSNUM4', 'STYSNUM5', 'STYSNUM6', 'STYSNUM7']);
});

test('key boxes give skull keys precedence over keycards (including IDKFA)', () => {
  const keysOf = (cards: boolean[]): string[] =>
    buildStatusBar(makePlayer({ cards }))
      .filter((q) => q.name.startsWith('STKEYS'))
      .map((q) => q.name);

  assert.deepEqual(keysOf([false, false, false, false, false, false]), []);
  assert.deepEqual(keysOf([true, true, true, false, false, false]), ['STKEYS0', 'STKEYS1', 'STKEYS2']);
  assert.deepEqual(keysOf([false, false, false, true, true, true]), ['STKEYS3', 'STKEYS4', 'STKEYS5']);
  // IDKFA gives all 6 cards -> all 3 skulls must win!
  assert.deepEqual(keysOf([true, true, true, true, true, true]), ['STKEYS3', 'STKEYS4', 'STKEYS5']);
  // Mixed: blue card only, yellow both -> skull, red skull only.
  assert.deepEqual(keysOf([true, true, false, false, true, true]), ['STKEYS0', 'STKEYS4', 'STKEYS5']);
});

test('negative health clamps to 0% on status bar instead of rendering positive magnitude', () => {
  const player = makePlayer({ health: -42 });
  const quads = buildStatusBar(player);
  // Health digits are drawn right-justified ending at x=90, y=171 (each width 14 -> x=76 for single digit).
  const healthDigits = quads.filter((q) => q.y === 171 && q.x >= 48 && q.x < 90 && q.name.startsWith('STT'));
  assert.deepEqual(healthDigits.map((q) => ({ name: q.name, x: q.x })), [{ name: 'STTNUM0', x: 76 }]);

  // Face fallback also shows STFDEAD0 for negative health.
  const face = quads.find((q) => q.x === 143 && q.y === 168);
  assert.equal(face?.name, 'STFDEAD0');
});

test('DEMO1-DEMO3 playsim trace is 100% invariant with live statusBar.tick() running', () => {
  const buf = readFileSync('./doom1.wad');
  const wad = new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);

  for (const demoName of ['DEMO1', 'DEMO2', 'DEMO3'] as const) {
    const demo = readDemo(wad, demoName);

    const run = (withStatusBar: boolean): { trace: string[]; faces: Set<string> } => {
      const startDraws = pRandomCount();
      const level = G_LoadLevel(wad, `E${demo.episode}M${demo.map}`, demo.skill);
      const { player } = level;
      const mo = player.mo!;
      const st = withStatusBar ? createStatusBar() : null;
      st?.reset(player);
      const trace: string[] = [];
      const faces = new Set<string>();

      for (let t = 0; t < demo.cmds.length; t++) {
        const c = demo.cmds[t];
        player.cmd.forwardMove = c.forwardMove;
        player.cmd.sideMove = c.sideMove;
        player.cmd.angleTurn = c.angleTurn;
        player.cmd.buttons = c.buttons;
        P_Ticker([player]);
        if (st) {
          st.tick(player);
          faces.add(st.faceLump());
          st.build(player);
        }
        const { prndIndex } = randomIndices();
        trace.push(`${t}:${prndIndex}:${pRandomCount() - startDraws}:${mo.x}:${mo.y}:${mo.angle >>> 0}:${player.health}`);
      }
      return { trace, faces };
    };

    const baseline = run(false);
    const withSt = run(true);
    assert.deepEqual(withSt.trace, baseline.trace, `${demoName} diverged when statusBar.tick() was active!`);
    assert.ok(withSt.faces.size >= 4, `${demoName} should animate through multiple mugshot states, got: ${[...withSt.faces].join(', ')}`);
  }
});
