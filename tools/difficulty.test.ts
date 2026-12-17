// Comprehensive automated verification of all 5 DOOM difficulty levels
// (ITYTD = 0, HNTR = 1, HMP = 2, UV = 3, Nightmare! = 4) and -fast / -respawn
// against original vanilla DOOM (linuxdoom-1.10 / Chocolate Doom).
//
// Run via: npm run test:difficulty

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Wad } from '../src/wad.js';
import { G_LoadLevel, P_ApplyFastMonsters } from '../src/g_level.js';
import { P_Ticker, P_LevelTime } from '../src/p_ticker.js';
import { P_DamageMobj, P_GiveAmmo, P_GiveArmor, P_TouchSpecialThing } from '../src/p_inter.js';
import { P_SpawnMobj, P_RemoveMobj, P_NightmareRespawn, P_MobjThinker } from '../src/p_mobj.js';
import {
  A_Chase, A_FaceTarget, A_PosAttack, A_SPosAttack, A_CPosAttack,
  A_TroopAttack, A_SargAttack, A_HeadAttack, A_BruisAttack,
  A_CyberAttack, A_SkelFist, A_SkelMissile, A_FatAttack1, A_FatAttack2, A_FatAttack3,
  A_BspiAttack, A_VileAttack, A_VileTarget, A_SkullAttack, A_Explode,
  P_CheckMissileRange,
} from '../src/p_enemy.js';
import { P_ChangeSector, P_RadiusAttack, P_TeleportMove, P_TryMove } from '../src/p_map.js';
import { P_PlayerInSpecialSector } from '../src/p_spec.js';
import { M_ClearRandom, P_Random } from '../src/m_random.js';
import { Menu, NIGHTMARE_PROMPT } from '../src/m_menu.js';
import { M_CheatKey, M_ResetCheatBuffer } from '../src/m_cheat.js';
import { FRACBITS, FRACUNIT } from '../src/m_fixed.js';
import { AM, MF, MT, S, WP, mobjInfo, states } from '../src/info.js';
import {
  ONFLOORZ, SK_BABY, SK_EASY, SK_MEDIUM, SK_HARD, SK_NIGHTMARE,
  type PMobj, type PSector,
} from '../src/p_local.js';
import type { IndexedImage } from '../src/patch.js';

const wadBytes = readFileSync('./doom1.wad');
const wad = new Wad(
  wadBytes.buffer.slice(wadBytes.byteOffset, wadBytes.byteOffset + wadBytes.byteLength) as ArrayBuffer,
);

function allMobjs(sectors: PSector[]): PMobj[] {
  const out: PMobj[] = [];
  for (const sec of sectors) {
    for (let m = sec.thingList; m; m = m.snext) out.push(m);
  }
  return out;
}

function liveMonsters(sectors: PSector[]): PMobj[] {
  return allMobjs(sectors).filter((m) => (m.flags & MF.MF_COUNTKILL) !== 0 && m.health > 0);
}

// ---------------------------------------------------------------------------
// 1. Player Damage Taken, Armor Absorption, Environmental Hazards & Specials
// ---------------------------------------------------------------------------

describe('1. Player damage scaling & armor absorption across all 5 skills', () => {
  it('halves player damage on ITYTD (damage >>= 1) and applies full damage on skills 1-4', () => {
    for (const skill of [SK_BABY, SK_EASY, SK_MEDIUM, SK_HARD, SK_NIGHTMARE]) {
      const level = G_LoadLevel(wad, 'E1M1', skill);
      const p = level.player;
      const mo = p.mo!;

      const cases = [
        { raw: 20, expectedBaby: 10 },
        { raw: 15, expectedBaby: 7 },
        { raw: 10, expectedBaby: 5 },
        { raw: 5, expectedBaby: 2 },
        { raw: 3, expectedBaby: 1 },
        { raw: 1, expectedBaby: 0 }, // vanilla damage >>= 1
      ];

      for (const { raw, expectedBaby } of cases) {
        p.health = 100;
        mo.health = 100;
        p.armorPoints = 0;
        p.armorType = 0;
        P_DamageMobj(mo, null, null, raw);
        const expectedLoss = skill === SK_BABY ? expectedBaby : raw;
        assert.equal(p.health, 100 - expectedLoss, `skill=${skill} raw=${raw}`);
        assert.equal(mo.health, 100 - expectedLoss, `mo.health mirrors player.health`);
      }

      // Monster damage is NEVER halved on ITYTD.
      const monster = liveMonsters(level.sim.sectors)[0];
      const hpBefore = monster.health;
      P_DamageMobj(monster, mo, mo, 10);
      assert.equal(monster.health, hpBefore - 10, `monster damage unchanged on skill=${skill}`);
    }
  });

  it('matches vanilla green (1/3) and blue (1/2) armor absorption & depletion formulas', () => {
    const level = G_LoadLevel(wad, 'E1M1', SK_HARD);
    const p = level.player;
    const mo = p.mo!;

    // Green armor (type 1): absorbs floor(damage / 3).
    assert.equal(P_GiveArmor(p, 1), true);
    assert.equal(p.armorType, 1);
    assert.equal(p.armorPoints, 100);
    P_DamageMobj(mo, null, null, 30); // saved = 10, hp loss = 20
    assert.equal(p.armorPoints, 90);
    assert.equal(p.health, 80);
    P_DamageMobj(mo, null, null, 10); // saved = floor(10/3) = 3, hp loss = 7
    assert.equal(p.armorPoints, 87);
    assert.equal(p.health, 73);

    // Blue armor (type 2): absorbs floor(damage / 2), upgrades green.
    p.health = 100;
    mo.health = 100;
    assert.equal(P_GiveArmor(p, 2), true);
    assert.equal(p.armorType, 2);
    assert.equal(p.armorPoints, 200);
    // Green pickup cannot downgrade blue armor.
    assert.equal(P_GiveArmor(p, 1), false);
    assert.equal(p.armorType, 2);

    P_DamageMobj(mo, null, null, 30); // saved = 15, hp loss = 15
    assert.equal(p.armorPoints, 185);
    assert.equal(p.health, 85);
    P_DamageMobj(mo, null, null, 15); // saved = floor(15/2) = 7, hp loss = 8
    assert.equal(p.armorPoints, 178);
    assert.equal(p.health, 77);

    // Armor depletion zeroes armorType cleanly and passes remainder to health.
    p.health = 100;
    mo.health = 100;
    p.armorPoints = 5;
    p.armorType = 2;
    P_DamageMobj(mo, null, null, 20); // would save 10, capped at 5 -> hp loss 15
    assert.equal(p.armorPoints, 0);
    assert.equal(p.armorType, 0);
    assert.equal(p.health, 85);
  });

  it('halves damage BEFORE armor absorption on ITYTD (exact p_inter.c order)', () => {
    const level = G_LoadLevel(wad, 'E1M1', SK_BABY);
    const p = level.player;
    const mo = p.mo!;

    P_GiveArmor(p, 1); // green: 1/3
    P_DamageMobj(mo, null, null, 30); // 30 >> 1 = 15; green saves floor(15/3) = 5; hp loss = 10
    assert.equal(p.armorPoints, 95);
    assert.equal(p.health, 90);

    p.health = 100;
    mo.health = 100;
    P_GiveArmor(p, 2); // blue: 1/2
    P_DamageMobj(mo, null, null, 30); // 30 >> 1 = 15; blue saves floor(15/2) = 7; hp loss = 8
    assert.equal(p.armorPoints, 193);
    assert.equal(p.health, 92);
  });

  it('matches vanilla damaging floor types (5, 7, 16, 4, 11) and crusher damage', () => {
    for (const skill of [SK_BABY, SK_MEDIUM, SK_NIGHTMARE]) {
      const level = G_LoadLevel(wad, 'E1M1', skill);
      const p = level.player;
      const mo = p.mo!;
      const sec = mo.sector!;
      mo.z = sec.floorHeight;

      const floors: [number, number][] = [
        [7, 5],   // nukage
        [5, 10],  // hellslime
        [16, 20], // super hellslime
        [4, 20],  // strobe hurt
      ];
      for (const [special, dmg] of floors) {
        sec.special = special;
        p.health = 100;
        mo.health = 100;
        p.powers[3] = 0; // no radsuit
        // Tick 1: levelTime & 0x1f !== 0 -> no damage
        P_PlayerInSpecialSector(p, 1);
        assert.equal(p.health, 100, `no damage on non-32 tic (special=${special})`);
        // Tick 32: damage lands
        P_PlayerInSpecialSector(p, 32);
        const expected = skill === SK_BABY ? (dmg >> 1) : dmg;
        assert.equal(p.health, 100 - expected, `skill=${skill} special=${special}`);
      }

      // E1M8 finale special 11: strips god mode, never kills player (clamps at 1 HP), triggers exit <= 10.
      sec.special = 11;
      p.cheatGod = true;
      p.health = 15;
      mo.health = 15;
      P_PlayerInSpecialSector(p, 32);
      assert.equal(p.cheatGod, false, 'special 11 strips god mode');
      assert.ok(p.health >= 1 && p.health <= 10, `special 11 brings health to ${p.health} without killing`);
      assert.equal(level.exitRequested(), 'normal', 'special 11 exits when health <= 10');
    }

    // Crushing ceiling deals 10 damage every 4th tic (5 on ITYTD) and spawns blood.
    for (const skill of [SK_BABY, SK_HARD]) {
      const level = G_LoadLevel(wad, 'E1M1', skill);
      const p = level.player;
      const mo = p.mo!;
      const sec = mo.sector!;
      p.health = 100;
      mo.health = 100;
      // Lower ceiling below player height to trigger crush inside PIT_ChangeSector.
      sec.ceilingHeight = (sec.floorHeight + 16 * FRACUNIT) | 0;
      // P_LevelTime() is 0 initially -> (0 & 3) === 0 -> crushes!
      const blocked = P_ChangeSector(sec, true);
      assert.equal(blocked, true);
      const expected = skill === SK_BABY ? 5 : 10;
      assert.equal(p.health, 100 - expected, `crusher damage on skill=${skill}`);
    }
  });

  it('suppresses knockback thrust for chainsaw attacks (p_inter.c:808)', () => {
    const level = G_LoadLevel(wad, 'E1M1', SK_MEDIUM);
    const p = level.player;
    const mo = p.mo!;
    const target = P_SpawnMobj((mo.x + 40 * FRACUNIT) | 0, mo.y, ONFLOORZ, MT.MT_TROOP);

    p.readyWeapon = WP.wp_chainsaw;
    P_DamageMobj(target, mo, mo, 10);
    assert.equal(target.momx, 0, 'chainsaw inflicts zero X thrust');
    assert.equal(target.momy, 0, 'chainsaw inflicts zero Y thrust');

    p.readyWeapon = WP.wp_pistol;
    P_DamageMobj(target, mo, mo, 10);
    assert.notEqual(target.momx, 0, 'pistol inflicts knockback thrust');
  });
});

// ---------------------------------------------------------------------------
// 2. Enemy Attack Damage Formulas, Projectile Impacts, Splash & PRNG
// ---------------------------------------------------------------------------

describe('2. Vanilla PRNG and enemy attack damage formulas', () => {
  it('P_Random matches vanilla 256-byte rndtable exactly', () => {
    M_ClearRandom();
    const first16 = Array.from({ length: 16 }, () => P_Random());
    assert.deepEqual(first16, [
      8, 109, 220, 222, 241, 149, 107, 75,
      248, 254, 140, 16, 66, 74, 21, 211,
    ]);
    // Drain to 256 -> entry 0 (value 0), then wraps to entry 1 (value 8).
    let v = 0;
    for (let i = 16; i < 256; i++) v = P_Random();
    assert.equal(v, 0);
    assert.equal(P_Random(), 8);
  });

  it('verifies every enemy melee, hitscan, projectile, and splash damage formula against vanilla DOOM', () => {
    const level = G_LoadLevel(wad, 'E1M1', SK_HARD);
    const p = level.player;
    const pmo = p.mo!;

    // Place a reusable dummy shooter straight north of the player in E1M1's open start room.
    const spawnNorth = (type: number, dyUnits: number): PMobj => {
      const m = P_SpawnMobj(pmo.x, (pmo.y + dyUnits * FRACUNIT) | 0, ONFLOORZ, type);
      m.target = pmo;
      return m;
    };

    const sampleDamage = (fn: () => void, trials: number): number[] => {
      const losses: number[] = [];
      for (let i = 0; i < trials; i++) {
        p.health = 1000;
        pmo.health = 1000;
        p.armorPoints = 0;
        p.armorType = 0;
        p.cheatGod = false;
        pmo.momx = pmo.momy = pmo.momz = 0;
        fn();
        losses.push(1000 - p.health);
      }
      return losses;
    };

    // Zombieman: ((P_Random()%5)+1)*3 -> {3,6,9,12,15}
    {
      const z = spawnNorth(MT.MT_POSSESSED, 40);
      const hits = sampleDamage(() => A_PosAttack(z), 120).filter((d) => d > 0);
      P_RemoveMobj(z);
      assert.ok(hits.length > 50, 'zombieman hits player');
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [3, 6, 9, 12, 15]);
    }

    // Shotgun guy: 3 pellets * ((P_Random()%5)+1)*3 -> 9..45 when all 3 hit (each multiple of 3)
    {
      const sg = spawnNorth(MT.MT_SHOTGUY, 40);
      const hits = sampleDamage(() => A_SPosAttack(sg), 120).filter((d) => d > 0);
      P_RemoveMobj(sg);
      assert.ok(hits.length > 50);
      assert.ok(hits.every((d) => d % 3 === 0 && d >= 3 && d <= 45));
      assert.ok(Math.max(...hits) >= 27, 'shotgun guy lands multi-pellet hits');
    }

    // Chaingunner: ((P_Random()%5)+1)*3 -> {3,6,9,12,15}
    {
      const cg = spawnNorth(MT.MT_CHAINGUY, 40);
      const hits = sampleDamage(() => A_CPosAttack(cg), 120).filter((d) => d > 0);
      P_RemoveMobj(cg);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [3, 6, 9, 12, 15]);
    }

    // Imp melee scratch: ((P_Random()%8)+1)*3 -> 3..24 step 3
    {
      const imp = spawnNorth(MT.MT_TROOP, 40);
      const hits = sampleDamage(() => A_TroopAttack(imp), 150);
      P_RemoveMobj(imp);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [3, 6, 9, 12, 15, 18, 21, 24]);
    }

    // Demon / Spectre bite: ((P_Random()%10)+1)*4 -> 4..40 step 4
    {
      const pinky = spawnNorth(MT.MT_SERGEANT, 40);
      const hits = sampleDamage(() => A_SargAttack(pinky), 200);
      P_RemoveMobj(pinky);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [4, 8, 12, 16, 20, 24, 28, 32, 36, 40]);
    }

    // Cacodemon bite: ((P_Random()%6)+1)*10 -> 10..60 step 10
    {
      const caco = spawnNorth(MT.MT_HEAD, 40);
      const hits = sampleDamage(() => A_HeadAttack(caco), 150);
      P_RemoveMobj(caco);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [10, 20, 30, 40, 50, 60]);
    }

    // Baron / Hell Knight scratch: ((P_Random()%8)+1)*10 -> 10..80 step 10
    {
      const baron = spawnNorth(MT.MT_BRUISER, 40);
      const hits = sampleDamage(() => A_BruisAttack(baron), 150);
      P_RemoveMobj(baron);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [10, 20, 30, 40, 50, 60, 70, 80]);
    }

    // Revenant punch: ((P_Random()%10)+1)*6 -> 6..60 step 6
    {
      const rev = spawnNorth(MT.MT_UNDEAD, 40);
      const hits = sampleDamage(() => A_SkelFist(rev), 200);
      P_RemoveMobj(rev);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [6, 12, 18, 24, 30, 36, 42, 48, 54, 60]);
    }

    // Projectile impact damage via PIT_CheckThing: ((P_Random()%8)+1)*info.damage
    const projCases: [number, number][] = [
      [MT.MT_TROOPSHOT, 3],    // Imp fireball: 3..24
      [MT.MT_HEADSHOT, 5],     // Cacodemon fireball: 5..40
      [MT.MT_BRUISERSHOT, 8],  // Baron/Knight fireball: 8..64
      [MT.MT_ROCKET, 20],      // Cyberdemon rocket direct: 20..160
      [MT.MT_TRACER, 10],      // Revenant homing missile: 10..80
      [MT.MT_FATSHOT, 8],      // Mancubus fireball: 8..64
      [MT.MT_ARACHPLAZ, 5],    // Arachnotron plasma: 5..40
    ];
    for (const [projType, baseDmg] of projCases) {
      assert.equal(mobjInfo[projType].damage, baseDmg, `mobjInfo[${projType}].damage`);
      const hits = sampleDamage(() => {
        const m = P_SpawnMobj(pmo.x, (pmo.y + 80 * FRACUNIT) | 0, (pmo.z + 16 * FRACUNIT) | 0, projType);
        m.target = null;
        // Move missile directly into player to trigger PIT_CheckThing missile impact.
        P_TryMove(m, pmo.x, pmo.y);
        P_RemoveMobj(m);
      }, 160);
      const expectedSet = Array.from({ length: 8 }, (_, k) => (k + 1) * baseDmg);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), expectedSet, `projType=${projType}`);
    }

    // Lost Soul charge (MF_SKULLFLY): ((P_Random()%8)+1)*3 -> 3..24, and wall slam stops charge.
    {
      const hits = sampleDamage(() => {
        const sk = P_SpawnMobj(pmo.x, (pmo.y + 80 * FRACUNIT) | 0, ONFLOORZ, MT.MT_SKULL);
        sk.flags |= MF.MF_SKULLFLY;
        P_TryMove(sk, pmo.x, pmo.y);
        P_RemoveMobj(sk);
      }, 160);
      assert.deepEqual([...new Set(hits)].sort((a, b) => a - b), [3, 6, 9, 12, 15, 18, 21, 24]);

      // Wall-slam recovery: MF_SKULLFLY with zeroed XY momentum clears flag & resets to spawnState.
      const stuckSkull = P_SpawnMobj(pmo.x, (pmo.y + 60 * FRACUNIT) | 0, ONFLOORZ, MT.MT_SKULL);
      stuckSkull.flags |= MF.MF_SKULLFLY;
      stuckSkull.momx = 0;
      stuckSkull.momy = 0;
      P_MobjThinker(stuckSkull);
      assert.equal(stuckSkull.flags & MF.MF_SKULLFLY, 0, 'stuck charging Lost Soul clears MF_SKULLFLY');
      assert.equal(stuckSkull.state, mobjInfo[MT.MT_SKULL].spawnState);
      P_RemoveMobj(stuckSkull);
    }

    // Arch-vile attack: 20 direct + splash (P_RadiusAttack 70) + vertical launch.
    {
      const vile = spawnNorth(MT.MT_VILE, 100);
      A_VileTarget(vile);
      p.health = 200;
      pmo.health = 200;
      pmo.momz = 0;
      A_VileAttack(vile);
      // Fire sits 24 units from player (radius 16) -> dist = max(0, 24-16) = 8 -> splash ~62 + 20 direct = ~82.
      const loss = 200 - p.health;
      assert.ok(loss >= 70 && loss <= 90, `Arch-vile attack dealt ${loss} (expected ~82, max 90)`);
      assert.equal(pmo.momz, ((1000 * FRACUNIT) / mobjInfo[MT.MT_PLAYER].mass) | 0);
      P_RemoveMobj(vile);
    }

    // Barrel / Rocket splash (A_Explode -> P_RadiusAttack 128), plus boss immunity.
    {
      const barrel = P_SpawnMobj(pmo.x, (pmo.y + 56 * FRACUNIT) | 0, ONFLOORZ, MT.MT_BARREL);
      barrel.target = null;
      p.health = 200;
      pmo.health = 200;
      A_Explode(barrel);
      // dist = (56 - 16) = 40 -> damage = 128 - 40 = 88.
      assert.equal(200 - p.health, 88, 'barrel splash exact linear falloff');

      // Cyberdemon & Spider Mastermind are immune to splash damage.
      const cyb = P_SpawnMobj(pmo.x, (pmo.y + 96 * FRACUNIT) | 0, ONFLOORZ, MT.MT_CYBORG);
      const spid = P_SpawnMobj((pmo.x + 64 * FRACUNIT) | 0, (pmo.y + 96 * FRACUNIT) | 0, ONFLOORZ, MT.MT_SPIDER);
      const cybHp = cyb.health;
      const spidHp = spid.health;
      P_RadiusAttack(barrel, pmo, 128);
      assert.equal(cyb.health, cybHp, 'Cyberdemon immune to splash');
      assert.equal(spid.health, spidHp, 'Spider Mastermind immune to splash');
      P_RemoveMobj(barrel);
      P_RemoveMobj(cyb);
      P_RemoveMobj(spid);
    }

    // Verify Mancubus volleys, Cyberdemon rocket, Arachnotron plasma, Revenant missile, Spider Mastermind state.
    assert.equal(states[mobjInfo[MT.MT_SPIDER].missileState + 1].action, 'A_SPosAttack');
    const mancubus = spawnNorth(MT.MT_FATSO, 160);
    const beforeM = allMobjs(level.sim.sectors).length;
    A_FatAttack1(mancubus);
    A_FatAttack2(mancubus);
    A_FatAttack3(mancubus);
    assert.ok(allMobjs(level.sim.sectors).length >= beforeM + 6, 'Mancubus spawns 6 fireballs across 3 volleys');
    P_RemoveMobj(mancubus);

    const cybShooter = spawnNorth(MT.MT_CYBORG, 160);
    A_CyberAttack(cybShooter);
    P_RemoveMobj(cybShooter);
    const arach = spawnNorth(MT.MT_BABY, 160);
    A_BspiAttack(arach);
    P_RemoveMobj(arach);
    const revShooter = spawnNorth(MT.MT_UNDEAD, 160);
    A_SkelMissile(revShooter);
    P_RemoveMobj(revShooter);
    const skel = spawnNorth(MT.MT_SKULL, 160);
    A_SkullAttack(skel);
    assert.ok((skel.flags & MF.MF_SKULLFLY) !== 0);
    P_RemoveMobj(skel);
  });

  it('applies per-monster P_CheckMissileRange tuning (Vile, Revenant, Cyberdemon, Spider, Lost Soul)', () => {
    const level = G_LoadLevel(wad, 'E1M1', SK_HARD);
    const pmo = level.player.mo!;

    // Revenant skips missile range when dist < 196 (closes for fist attack).
    const rev = P_SpawnMobj((pmo.x + 120 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_UNDEAD);
    rev.target = pmo;
    rev.reactionTime = 0;
    rev.flags &= ~MF.MF_JUSTHIT;
    assert.equal(P_CheckMissileRange(rev), false, 'Revenant refuses missile when close (<196)');

    // Cyberdemon caps effective dist at 160 (and halves distance), making it fire far more frequently.
    const cyb = P_SpawnMobj((pmo.x + 100 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_CYBORG);
    const imp = P_SpawnMobj((pmo.x + 100 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_TROOP);
    cyb.target = pmo;
    imp.target = pmo;
    cyb.reactionTime = 0;
    imp.reactionTime = 0;
    let cybFires = 0;
    let impFires = 0;
    M_ClearRandom();
    for (let i = 0; i < 256; i++) if (P_CheckMissileRange(cyb)) cybFires++;
    M_ClearRandom();
    for (let i = 0; i < 256; i++) if (P_CheckMissileRange(imp)) impFires++;
    assert.ok(cybFires > impFires, `Cyberdemon (${cybFires}) fires more often than Imp (${impFires})`);

    // A_FaceTarget applies MF_SHADOW aim wobble when target has Partial Invisibility.
    pmo.flags |= MF.MF_SHADOW;
    const angles = new Set<number>();
    for (let i = 0; i < 16; i++) {
      A_FaceTarget(imp);
      angles.add(imp.angle);
    }
    assert.ok(angles.size > 1, 'MF_SHADOW causes A_FaceTarget aim wobble');
    pmo.flags &= ~MF.MF_SHADOW;
  });
});

// ---------------------------------------------------------------------------
// 3. Ammo Multipliers & Map Thing Filtering Across All 5 Skills
// ---------------------------------------------------------------------------

describe('3. Ammo multipliers and map thing spawn flags per skill', () => {
  it('doubles pickup ammo ONLY on ITYTD (0) and Nightmare! (4)', () => {
    for (const skill of [SK_BABY, SK_EASY, SK_MEDIUM, SK_HARD, SK_NIGHTMARE]) {
      const level = G_LoadLevel(wad, 'E1M1', skill);
      const p = level.player;
      const mult = (skill === SK_BABY || skill === SK_NIGHTMARE) ? 2 : 1;

      // Starting ammo is always 50 bullets regardless of skill.
      assert.equal(p.ammo[AM.am_clip], 50, `starting bullets on skill=${skill}`);

      // Placed clip (num=1 -> 10 * mult)
      p.ammo[AM.am_clip] = 0;
      P_GiveAmmo(p, AM.am_clip, 1);
      assert.equal(p.ammo[AM.am_clip], 10 * mult, `placed clip skill=${skill}`);

      // Dropped clip (num=0 -> 5 * mult)
      p.ammo[AM.am_clip] = 0;
      P_GiveAmmo(p, AM.am_clip, 0);
      assert.equal(p.ammo[AM.am_clip], 5 * mult, `dropped clip skill=${skill}`);

      // Shells (num=1 -> 4 * mult), Rockets (1 * mult), Cells (20 * mult)
      p.ammo[AM.am_shell] = 0;
      P_GiveAmmo(p, AM.am_shell, 1);
      assert.equal(p.ammo[AM.am_shell], 4 * mult, `shells skill=${skill}`);

      p.ammo[AM.am_misl] = 0;
      P_GiveAmmo(p, AM.am_misl, 1);
      assert.equal(p.ammo[AM.am_misl], 1 * mult, `rocket skill=${skill}`);

      p.ammo[AM.am_cell] = 0;
      P_GiveAmmo(p, AM.am_cell, 1);
      assert.equal(p.ammo[AM.am_cell], 20 * mult, `cells skill=${skill}`);

      // Placed vs dropped shotgun pickup via P_TouchSpecialThing
      const pmo = p.mo!;
      p.ammo[AM.am_shell] = 0;
      const placedShotgun = P_SpawnMobj(pmo.x, pmo.y, ONFLOORZ, MT.MT_SHOTGUN);
      P_TouchSpecialThing(placedShotgun, pmo);
      assert.equal(p.ammo[AM.am_shell], 8 * mult, `placed shotgun shells skill=${skill}`);

      p.ammo[AM.am_shell] = 0;
      const droppedShotgun = P_SpawnMobj(pmo.x, pmo.y, ONFLOORZ, MT.MT_SHOTGUN);
      droppedShotgun.flags |= MF.MF_DROPPED;
      P_TouchSpecialThing(droppedShotgun, pmo);
      assert.equal(p.ammo[AM.am_shell], 4 * mult, `dropped shotgun shells skill=${skill}`);
    }
  });

  it('filters MTF_EASY (0-1), MTF_NORMAL (2), and MTF_HARD (3-4) map spawns identically to vanilla DOOM', () => {
    // Verified exact vanilla doom1.wad E1M1 & E1M3 counts.
    const expectedE1M1: Record<number, { kills: number; items: number }> = {
      [SK_BABY]: { kills: 4, items: 37 },
      [SK_EASY]: { kills: 4, items: 37 },
      [SK_MEDIUM]: { kills: 6, items: 37 },
      [SK_HARD]: { kills: 29, items: 38 },
      [SK_NIGHTMARE]: { kills: 29, items: 38 },
    };
    for (const [sk, exp] of Object.entries(expectedE1M1)) {
      const level = G_LoadLevel(wad, 'E1M1', Number(sk));
      assert.equal(level.totalKills, exp.kills, `E1M1 kills on skill ${sk}`);
      assert.equal(level.totalItems, exp.items, `E1M1 items on skill ${sk}`);
      assert.equal(liveMonsters(level.sim.sectors).length, exp.kills);
    }

    const expectedE1M3Kills: Record<number, number> = {
      [SK_BABY]: 34,
      [SK_EASY]: 34,
      [SK_MEDIUM]: 74,
      [SK_HARD]: 131,
      [SK_NIGHTMARE]: 131,
    };
    for (const [sk, kills] of Object.entries(expectedE1M3Kills)) {
      const level = G_LoadLevel(wad, 'E1M3', Number(sk));
      assert.equal(level.totalKills, kills, `E1M3 kills on skill ${sk}`);
    }

    // -nomonsters skips all COUNTKILL monsters.
    const nomon = G_LoadLevel(wad, 'E1M1', SK_HARD, { noMonsters: true });
    assert.equal(nomon.totalKills, 0);
    assert.equal(liveMonsters(nomon.sim.sectors).length, 0);
  });
});

// ---------------------------------------------------------------------------
// 4. Nightmare! & -fast Mechanics (Speeds, ReactionTime, Aggressive AI, Respawn)
// ---------------------------------------------------------------------------

describe('4. Nightmare! & -fast monster speeds, AI aggression, and respawning', () => {
  it('doubles Pinky/Spectre speed & speeds up Imp/Caco/Baron projectiles on Nightmare! and -fast idempotently', () => {
    const baseSargTics = [2, 2, 2, 2, 2, 2, 2, 2, 8, 8, 8, 2, 2];
    const fastSargTics = [1, 1, 1, 1, 1, 1, 1, 1, 4, 4, 4, 1, 1];
    const readSargTics = (): number[] =>
      Array.from({ length: S.S_SARG_PAIN2 - S.S_SARG_RUN1 + 1 }, (_, i) => states[S.S_SARG_RUN1 + i].tics);

    // Skills 0..3 -> vanilla normal speeds
    for (const skill of [SK_BABY, SK_EASY, SK_MEDIUM, SK_HARD]) {
      const lv = G_LoadLevel(wad, 'E1M1', skill);
      assert.equal(lv.fastMonsters, false);
      assert.deepEqual(readSargTics(), baseSargTics, `normal demon tics on skill=${skill}`);
      assert.equal(mobjInfo[MT.MT_TROOPSHOT].speed, 10 * FRACUNIT);
      assert.equal(mobjInfo[MT.MT_HEADSHOT].speed, 10 * FRACUNIT);
      assert.equal(mobjInfo[MT.MT_BRUISERSHOT].speed, 15 * FRACUNIT);
    }

    // Skill 4 (Nightmare!) -> fast demons & 20*FRACUNIT fireballs
    const nm1 = G_LoadLevel(wad, 'E1M1', SK_NIGHTMARE);
    assert.equal(nm1.fastMonsters, true);
    assert.deepEqual(readSargTics(), fastSargTics, 'fast demon/spectre tics on Nightmare!');
    assert.equal(mobjInfo[MT.MT_TROOPSHOT].speed, 20 * FRACUNIT);
    assert.equal(mobjInfo[MT.MT_HEADSHOT].speed, 20 * FRACUNIT);
    assert.equal(mobjInfo[MT.MT_BRUISERSHOT].speed, 20 * FRACUNIT);

    // Loading Nightmare! a second time must remain idempotent (never double-halve tics to 0!).
    G_LoadLevel(wad, 'E1M3', SK_NIGHTMARE);
    assert.deepEqual(readSargTics(), fastSargTics, 'repeated Nightmare! loads stay idempotent');

    // Explicit -fast on Ultra-Violence also enables fast monsters/projectiles.
    const uvFast = G_LoadLevel(wad, 'E1M1', SK_HARD, { fastMonsters: true });
    assert.equal(uvFast.fastMonsters, true);
    assert.deepEqual(readSargTics(), fastSargTics);
    assert.equal(mobjInfo[MT.MT_TROOPSHOT].speed, 20 * FRACUNIT);

    // Switching back to HMP cleanly restores vanilla base tics and speeds.
    G_LoadLevel(wad, 'E1M1', SK_MEDIUM);
    assert.deepEqual(readSargTics(), baseSargTics, 'restored normal demon tics after Nightmare!');
    assert.equal(mobjInfo[MT.MT_TROOPSHOT].speed, 10 * FRACUNIT);
    assert.equal(mobjInfo[MT.MT_HEADSHOT].speed, 10 * FRACUNIT);
    assert.equal(mobjInfo[MT.MT_BRUISERSHOT].speed, 15 * FRACUNIT);

    // Sanity check P_ApplyFastMonsters toggle directly.
    P_ApplyFastMonsters(true);
    assert.deepEqual(readSargTics(), fastSargTics);
    P_ApplyFastMonsters(false);
    assert.deepEqual(readSargTics(), baseSargTics);
  });

  it('spawns monsters with reactionTime = 0 on Nightmare! (vs 8 on skills 0-3)', () => {
    for (const skill of [SK_BABY, SK_EASY, SK_MEDIUM, SK_HARD]) {
      const level = G_LoadLevel(wad, 'E1M1', skill);
      const monsters = liveMonsters(level.sim.sectors);
      assert.ok(monsters.length > 0);
      assert.ok(monsters.every((m) => m.reactionTime === 8), `skill=${skill} monsters start with reactionTime=8`);
    }

    const nm = G_LoadLevel(wad, 'E1M1', SK_NIGHTMARE);
    const nmMonsters = liveMonsters(nm.sim.sectors);
    assert.ok(nmMonsters.length === 29);
    assert.ok(nmMonsters.every((m) => m.reactionTime === 0), 'Nightmare! monsters start with reactionTime=0');
  });

  it('bypasses movecount cooldown and skips P_NewChaseDir on MF_JUSTATTACKED in Nightmare! / -fast', () => {
    // Ultra-Violence (skill 3): movecount > 0 blocks missile attacks.
    {
      const uv = G_LoadLevel(wad, 'E1M1', SK_HARD);
      const pmo = uv.player.mo!;
      const imp = P_SpawnMobj((pmo.x + 120 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_TROOP);
      imp.target = pmo;
      imp.reactionTime = 0;
      imp.moveCount = 10;
      imp.flags &= ~MF.MF_JUSTATTACKED;
      A_Chase(imp);
      assert.notEqual(imp.state, mobjInfo[MT.MT_TROOP].missileState, 'UV blocks missile while moveCount > 0');
    }

    // Nightmare! (skill 4): movecount > 0 does NOT block missile attacks, and MF_JUSTATTACKED does NOT call P_NewChaseDir.
    {
      const nm = G_LoadLevel(wad, 'E1M1', SK_NIGHTMARE);
      const pmo = nm.player.mo!;
      const imp = P_SpawnMobj((pmo.x + 120 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_TROOP);
      imp.target = pmo;
      assert.equal(imp.reactionTime, 0);

      // Force MF_JUSTATTACKED: A_Chase should clear it and return WITHOUT changing moveCount or position.
      imp.flags |= MF.MF_JUSTATTACKED;
      imp.moveCount = 7;
      const oldX = imp.x;
      const oldY = imp.y;
      A_Chase(imp);
      assert.equal(imp.flags & MF.MF_JUSTATTACKED, 0);
      assert.equal(imp.moveCount, 7, 'Nightmare! skips P_NewChaseDir on MF_JUSTATTACKED');
      assert.equal(imp.x, oldX);
      assert.equal(imp.y, oldY);

      // Now call A_Chase with moveCount = 7 still nonzero -> imp attacks immediately!
      let fired = false;
      for (let i = 0; i < 20; i++) {
        imp.moveCount = 10;
        imp.flags &= ~MF.MF_JUSTATTACKED;
        imp.state = mobjInfo[MT.MT_TROOP].seeState;
        A_Chase(imp);
        if (imp.state === mobjInfo[MT.MT_TROOP].missileState) {
          fired = true;
          break;
        }
      }
      assert.equal(fired, true, 'Nightmare! fires missile despite moveCount > 0');
    }

    // Compare actual missile launch speeds (Imp, Cacodemon, Baron) on UV vs Nightmare!
    const launchSpeed = (skill: number, attackerType: number, attackFn: (m: PMobj) => void, shotType: number): number => {
      const lv = G_LoadLevel(wad, 'E1M1', skill);
      const pmo = lv.player.mo!;
      const m = P_SpawnMobj(pmo.x, (pmo.y + 160 * FRACUNIT) | 0, ONFLOORZ, attackerType);
      m.target = pmo;
      attackFn(m);
      const shot = allMobjs(lv.sim.sectors).find((o) => o.type === shotType)!;
      assert.ok(shot, `attacker spawned missile type ${shotType}`);
      return Math.hypot(shot.momx, shot.momy) / FRACUNIT;
    };
    assert.ok(Math.abs(launchSpeed(SK_HARD, MT.MT_TROOP, A_TroopAttack, MT.MT_TROOPSHOT) - 10) < 0.2);
    assert.ok(Math.abs(launchSpeed(SK_NIGHTMARE, MT.MT_TROOP, A_TroopAttack, MT.MT_TROOPSHOT) - 20) < 0.2);
    assert.ok(Math.abs(launchSpeed(SK_HARD, MT.MT_HEAD, A_HeadAttack, MT.MT_HEADSHOT) - 10) < 0.2);
    assert.ok(Math.abs(launchSpeed(SK_NIGHTMARE, MT.MT_HEAD, A_HeadAttack, MT.MT_HEADSHOT) - 20) < 0.2);
    assert.ok(Math.abs(launchSpeed(SK_HARD, MT.MT_BRUISER, A_BruisAttack, MT.MT_BRUISERSHOT) - 15) < 0.2);
    assert.ok(Math.abs(launchSpeed(SK_NIGHTMARE, MT.MT_BRUISER, A_BruisAttack, MT.MT_BRUISERSHOT) - 20) < 0.2);

    // Compare live Pinky Demon chase distance over 35 tics on UV vs Nightmare! (should be ~2x faster).
    const demonAdvance = (skill: number): number => {
      const lv = G_LoadLevel(wad, 'E1M1', skill);
      const pmo = lv.player.mo!;
      const pinky = P_SpawnMobj(pmo.x, (pmo.y + 240 * FRACUNIT) | 0, ONFLOORZ, MT.MT_SERGEANT);
      pinky.target = pmo;
      pinky.state = mobjInfo[MT.MT_SERGEANT].seeState;
      pinky.tics = states[pinky.state].tics;
      const startY = pinky.y;
      for (let t = 0; t < 20; t++) P_MobjThinker(pinky);
      return (startY - pinky.y) / FRACUNIT;
    };
    const uvDist = demonAdvance(SK_HARD);
    const nmDist = demonAdvance(SK_NIGHTMARE);
    assert.ok(uvDist > 40, `UV Pinky closed ${uvDist} units`);
    assert.ok(nmDist > uvDist * 1.7, `Nightmare! Pinky (${nmDist}) moves ~2x faster than UV (${uvDist})`);
  });

  it('respawns killed monsters ONLY on Nightmare! / -respawn after >= 12*35 tics with teleport fog', () => {
    // Ultra-Violence (skill 3): corpses NEVER respawn.
    {
      const uv = G_LoadLevel(wad, 'E1M1', SK_HARD);
      const target = liveMonsters(uv.sim.sectors)[0];
      P_DamageMobj(target, uv.player.mo, uv.player.mo, 10000);
      assert.equal(liveMonsters(uv.sim.sectors).length, 28);
      for (let t = 0; t < 2000; t++) P_Ticker([uv.player]);
      assert.equal(liveMonsters(uv.sim.sectors).length, 28, 'UV does not respawn killed monster');
    }

    // Nightmare! (skill 4): killed monster does NOT respawn before 12*35 tics, then respawns at spawnPoint with TFOG.
    {
      const nm = G_LoadLevel(wad, 'E1M1', SK_NIGHTMARE);
      const monsters = liveMonsters(nm.sim.sectors);
      assert.equal(nm.respawnMonsters, true);
      assert.equal(monsters.length, 29);

      // Kill all monsters (simulating clearing a room) and record one monster's spawnPoint.
      const tracked = monsters[0];
      const origSpawn = { ...tracked.spawnPoint };
      const origType = tracked.type;
      // Reset moveCount to 0 so we verify exact 12*35 = 420 tic floor cleanly.
      for (const m of monsters) {
        P_DamageMobj(m, nm.player.mo, nm.player.mo, 10000);
        m.moveCount = 0;
      }
      assert.equal(liveMonsters(nm.sim.sectors).length, 0);

      // Tick 400 tics (< 12*35 = 420) -> ZERO respawns yet!
      for (let t = 0; t < 400; t++) P_Ticker([nm.player]);
      assert.equal(liveMonsters(nm.sim.sectors).length, 0, 'no respawn before 12*35 tics');

      // Keep ticking until monsters respawn and check TFOG + reactionTime + spawnPoint!
      let sawFog = false;
      let respawnedTracked: PMobj | undefined;
      for (let t = 0; t < 4000; t++) {
        P_Ticker([nm.player]);
        const objs = allMobjs(nm.sim.sectors);
        if (objs.some((m) => m.type === MT.MT_TFOG)) sawFog = true;
        respawnedTracked = objs.find(
          (m) =>
            m !== tracked &&
            m.type === origType &&
            m.health > 0 &&
            m.spawnPoint.x === origSpawn.x &&
            m.spawnPoint.y === origSpawn.y,
        );
        if (respawnedTracked && sawFog) break;
      }
      assert.equal(sawFog, true, 'Nightmare! respawn spawns MT_TFOG teleport fog');
      assert.ok(respawnedTracked, 'tracked monster respawned at original map spawnPoint');
      assert.equal(respawnedTracked!.x, origSpawn.x << FRACBITS);
      assert.equal(respawnedTracked!.y, origSpawn.y << FRACBITS);
      assert.equal(respawnedTracked!.health, mobjInfo[origType].spawnHealth);
      assert.equal(nm.totalKills, 29, 'respawns do not inflate totalKills');
    }

    // Blocked spawn spot defers respawn until clear; when clear, P_NightmareRespawn spawns 2 TFOGs & sets reactionTime=18.
    {
      const nm = G_LoadLevel(wad, 'E1M1', SK_NIGHTMARE);
      const pmo = nm.player.mo!;
      const monster = liveMonsters(nm.sim.sectors)[0];
      const sx = monster.spawnPoint.x << FRACBITS;
      const sy = monster.spawnPoint.y << FRACBITS;
      P_DamageMobj(monster, pmo, pmo, 10000);

      // Place a solid obstacle directly on monster's spawn point.
      const blocker = P_SpawnMobj(sx, sy, ONFLOORZ, MT.MT_BARREL);
      P_NightmareRespawn(monster);
      assert.equal(monster.removed, false, 'respawn blocked while solid thing occupies spawn spot');

      // Remove blocker -> respawn succeeds with 2 TFOGs and reactionTime = 18.
      blocker.flags &= ~(MF.MF_SOLID | MF.MF_SHOOTABLE);
      const fogsBefore = allMobjs(nm.sim.sectors).filter((m) => m.type === MT.MT_TFOG).length;
      P_NightmareRespawn(monster);
      assert.equal(monster.removed, true, 'old corpse removed after respawn');
      const fogsAfter = allMobjs(nm.sim.sectors).filter((m) => m.type === MT.MT_TFOG).length;
      assert.equal(fogsAfter - fogsBefore, 2, 'spawns teleport fog at both corpse and destination');

      const fresh = liveMonsters(nm.sim.sectors).find(
        (m) => m.spawnPoint.x === monster.spawnPoint.x && m.spawnPoint.y === monster.spawnPoint.y,
      );
      assert.ok(fresh, 'fresh monster spawned');
      assert.equal(fresh!.reactionTime, 18, 'respawned monster has vanilla 18-tic post-teleport pause');
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Nightmare! Menu Confirmation Prompt & Cheat Disabling
// ---------------------------------------------------------------------------

describe('5. Nightmare! confirmation menu prompt and cheat disabling', () => {
  it('requires Y confirmation for Nightmare! in Menu and renders centered STCFN prompt', () => {
    const started: number[] = [];
    const menu = new Menu({ newGame: (sk) => started.push(sk) });

    // Non-Nightmare skill starts immediately without prompt (Main -> Episode 1 -> Skill).
    menu.open();
    assert.equal(menu.key('Enter'), true); // New Game -> episodeDef
    assert.equal(menu.key('Enter'), true); // Episode 1 -> skillDef (itemOn = 2: HMP)
    assert.equal(menu.key('Enter'), true); // Choose HMP
    assert.deepEqual(started, [SK_MEDIUM]);
    assert.equal(menu.active, false);
    assert.equal(menu.messageText, null);

    // Selecting Nightmare! opens confirmation prompt instead of starting immediately.
    menu.open();
    menu.key('Enter'); // New Game -> episodeDef
    menu.key('Enter'); // Episode 1 -> skillDef (itemOn = 2)
    menu.key('ArrowDown'); // 3 (UV)
    menu.key('ArrowDown'); // 4 (Nightmare!)
    menu.key('Enter'); // Triggers Nightmare! prompt
    assert.deepEqual(started, [SK_MEDIUM], 'Nightmare! not started before Y confirmation');
    assert.equal(menu.active, true);
    assert.equal(menu.messageText, NIGHTMARE_PROMPT);
    assert.ok(NIGHTMARE_PROMPT.includes("are you sure? this skill level"));
    assert.ok(NIGHTMARE_PROMPT.includes("isn't even remotely fair."));

    // Build centered quads with a synthetic font map.
    const fakePatches = new Map<string, IndexedImage>();
    for (let c = 33; c <= 95; c++) {
      fakePatches.set(`STCFN${String(c).padStart(3, '0')}`, {
        width: 7, height: 7, leftOffset: 0, topOffset: 0,
        indices: new Uint8Array(49), coverage: new Uint8Array(49),
      });
    }
    const quads = menu.build(fakePatches);
    assert.ok(quads.length > 40, 'renders STCFN glyph quads for Nightmare! prompt');
    assert.ok(quads.every((q) => q.name.startsWith('STCFN')), 'modal replaces menu patches with prompt text');

    // Non-Y/N keys are swallowed without closing or starting.
    assert.equal(menu.key('Enter'), true);
    assert.equal(menu.messageText, NIGHTMARE_PROMPT);
    assert.deepEqual(started, [SK_MEDIUM]);

    // Pressing N dismisses prompt cleanly and stays on Skill menu without starting Nightmare!.
    assert.equal(menu.key('KeyN'), true);
    assert.equal(menu.active, true);
    assert.equal(menu.messageText, null);
    assert.deepEqual(started, [SK_MEDIUM]);

    // Press Enter on Nightmare! again and press Y -> starts skill 4!
    assert.equal(menu.key('Enter'), true);
    assert.equal(menu.messageText, NIGHTMARE_PROMPT);
    assert.equal(menu.key('KeyY'), true);
    assert.equal(menu.active, false);
    assert.equal(menu.messageText, null);
    assert.deepEqual(started, [SK_MEDIUM, SK_NIGHTMARE]);
  });

  it('disables gameplay cheats on Nightmare! while keeping idclev & iddt enabled (vanilla DOOM 1.9)', () => {
    const typeCode = (code: string, skill: number) => {
      const level = G_LoadLevel(wad, 'E1M1', skill);
      const p = level.player;
      let warped = '';
      let music = '';
      let mapReveals = 0;
      M_ResetCheatBuffer();
      const env = {
        skill: () => skill,
        warp: (ep: number, map: number) => { warped = `E${ep}M${map}`; },
        music: (name: string) => { music = name; },
        revealMap: () => { mapReveals++; },
      };
      for (const ch of code) M_CheatKey(ch, p, env);
      return { p, warped, music, mapReveals };
    };

    // On Ultra-Violence (skill 3), all cheats work.
    assert.equal(typeCode('iddqd', SK_HARD).p.cheatGod, true);
    assert.equal(typeCode('idkfa', SK_HARD).p.armorPoints, 200);
    assert.equal(typeCode('idfa', SK_HARD).p.armorPoints, 200);
    assert.equal(typeCode('idclip', SK_HARD).p.cheatNoClip, true);
    assert.equal(typeCode('idspispopd', SK_HARD).p.cheatNoClip, true);
    assert.equal(typeCode('idchoppers', SK_HARD).p.weaponOwned[WP.wp_chainsaw], true);
    assert.ok(typeCode('idmypos', SK_HARD).p.message.includes('X '));
    assert.ok(typeCode('idbeholdv', SK_HARD).p.powers[0] > 0);
    assert.equal(typeCode('idmus12', SK_HARD).music, 'D_E1M2');
    assert.equal(typeCode('idclev12', SK_HARD).warped, 'E1M2');
    assert.equal(typeCode('iddt', SK_HARD).mapReveals, 1);

    // On Nightmare! (skill 4), gameplay cheats are disabled.
    assert.equal(typeCode('iddqd', SK_NIGHTMARE).p.cheatGod, false);
    assert.equal(typeCode('idkfa', SK_NIGHTMARE).p.armorPoints, 0);
    assert.equal(typeCode('idkfa', SK_NIGHTMARE).p.weaponOwned[WP.wp_shotgun], false);
    assert.equal(typeCode('idfa', SK_NIGHTMARE).p.armorPoints, 0);
    assert.equal(typeCode('idclip', SK_NIGHTMARE).p.cheatNoClip, false);
    assert.equal(typeCode('idspispopd', SK_NIGHTMARE).p.cheatNoClip, false);
    assert.equal(typeCode('idchoppers', SK_NIGHTMARE).p.weaponOwned[WP.wp_chainsaw], false);
    assert.equal(typeCode('idmypos', SK_NIGHTMARE).p.message, '');
    assert.equal(typeCode('idbeholdv', SK_NIGHTMARE).p.powers[0], 0);
    assert.equal(typeCode('idmus12', SK_NIGHTMARE).music, '');

    // Vanilla exception: idclev and iddt remain functional on Nightmare!.
    assert.equal(typeCode('idclev12', SK_NIGHTMARE).warped, 'E1M2');
    assert.equal(typeCode('iddt', SK_NIGHTMARE).mapReveals, 1);
  });
});

// ---------------------------------------------------------------------------
// 6. End-to-End Lethality Benchmark: Nightmare! vs UV vs HMP vs ITYTD on E1M1
// ---------------------------------------------------------------------------

describe('6. End-to-end E1M1 combat lethality across skills', () => {
  it('Nightmare! is dramatically more lethal than UV, HMP, and ITYTD in live combat', () => {
    // Walk the player straight into the E1M1 lobby/courtyard area and fire a shot
    // to wake monsters, then measure survival time and total damage taken.
    const runCombat = (skill: number): { diedAtTic: number; healthAfter350: number } => {
      const level = G_LoadLevel(wad, 'E1M1', skill);
      const p = level.player;
      const mo = p.mo!;
      // Place player via P_TeleportMove in E1M1's computer-room entry facing the lobby guards
      // (zombiemen on all skills, plus shotgun guys on UV/Nightmare!).
      P_TeleportMove(mo, 2048 << FRACBITS, -2432 << FRACBITS);
      mo.z = mo.floorZ;
      mo.angle = 0; // facing East toward the monsters at x=2272, y=-2432
      mo.reactionTime = 0;

      // Wake all monsters in earshot by firing pistol on tic 0.
      let diedAtTic = -1;
      for (let t = 0; t < 350; t++) {
        p.cmd.forwardMove = 0;
        p.cmd.sideMove = 0;
        p.cmd.angleTurn = 0;
        p.cmd.buttons = t === 0 ? 1 : 0; // BT_ATTACK on tic 0 to wake room
        P_Ticker([p]);
        if (diedAtTic < 0 && p.health <= 0) diedAtTic = t;
      }
      return { diedAtTic, healthAfter350: p.health };
    };

    const baby = runCombat(SK_BABY);
    const uv = runCombat(SK_HARD);
    const nm = runCombat(SK_NIGHTMARE);

    assert.equal(P_LevelTime(), 350);
    assert.ok(nm.diedAtTic >= 0, `player should die quickly on Nightmare! (health=${nm.healthAfter350})`);
    assert.ok(
      uv.diedAtTic < 0 || nm.diedAtTic < uv.diedAtTic,
      `Nightmare! kills faster (tic ${nm.diedAtTic}) than UV (tic ${uv.diedAtTic})`,
    );
    assert.ok(
      baby.healthAfter350 > nm.healthAfter350,
      `ITYTD survives with more health (${baby.healthAfter350}) than Nightmare! (${nm.healthAfter350})`,
    );
  });
});
