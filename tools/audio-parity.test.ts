// Comprehensive automated unit tests for Audio & Music parity (Card #23).
// Runs headless in Node via:
//   npm run test:audio

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Wad } from '../src/wad.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { ANG90, ANG180, ANG270 } from '../src/r_point.js';
import { mobjInfo, MT, WP } from '../src/info.js';
import {
  setSoundBackend,
  type SoundBackend,
  type SoundOrigin,
} from '../src/s_sound.js';
import {
  SfxChannelEngine,
  computeSpatialParams,
  decodeDmxSound,
  isValidSfxName,
  isBossMap,
  titleMusicFor,
  intermissionMusicFor,
  finaleMusicFor,
  levelMusicFor,
  S_STEREO_SWING,
  S_E1M8_MIN_VOL,
  MAX_SFX_CHANNELS,
  SFX_BASE_GAIN,
  MUSIC_BASE_GAIN,
  type SfxVoiceHandle,
} from '../src/sound.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_RemoveMobj, P_SpawnMobj } from '../src/p_mobj.js';
import { ONFLOORZ, type PLine, type PMobj, type PPlayer, type PSector } from '../src/p_local.js';
import {
  T_MoveFloor, FloorType, MoveResult, P_SetFloorEnv, P_SetFloorLevelTime,
  type FloorMove,
} from '../src/p_floor.js';
import {
  T_MoveCeiling, CeilingType, CEILSPEED, P_SetCeilingLevelTime,
  type Ceiling,
} from '../src/p_ceilng.js';
import {
  T_VerticalDoor, DoorType, VDOORSPEED,
  type VLDoor,
} from '../src/p_doors.js';
import {
  T_PlatRaise, EV_DoPlat, PlatType, PLATSPEED, P_SetPlatLevel, P_SetPlatLevelTime,
  type Plat,
} from '../src/p_plats.js';
import { A_Punch, P_SetPsprEnv } from '../src/p_pspr.js';
import {
  A_PlayerScream, A_Hoof, A_Metal, A_BabyMetal,
  A_SkelWhoosh, A_SkelFist, A_FatRaise,
  A_VileStart, A_StartFire, A_FireCrackle, A_VileAttack,
  P_SetEnemyEnv,
} from '../src/p_enemy.js';
import { MusicPlayer } from '../src/music.js';
import { parseMus } from '../src/mus.js';
import { parseGenmidi } from '../src/genmidi.js';

const wadBuf = readFileSync('./doom1.wad');
const wad = new Wad(
  wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength) as ArrayBuffer,
);
const genmidiLump = wad.lump('GENMIDI');
const genmidiInstruments = parseGenmidi(genmidiLump);

interface MockVoice extends SfxVoiceHandle {
  sfx: string;
  vol: number;
  pan: number;
  stopped: boolean;
  finish: () => void;
}

function makeVoiceFactory(created: MockVoice[]) {
  return (sfx: string, vol: number, pan: number, onEnded: () => void): SfxVoiceHandle => {
    const v: MockVoice = {
      sfx,
      vol,
      pan,
      stopped: false,
      setGain(g: number) { this.vol = g; },
      setPan(p: number) { this.pan = p; },
      stop() { this.stopped = true; },
      finish() { onEnded(); },
    };
    created.push(v);
    return v;
  };
}

function makeSector(x = 100, y = 200, floor = 0, ceil = 128): PSector {
  const soundX = x * FRACUNIT;
  const soundY = y * FRACUNIT;
  return {
    floorHeight: floor * FRACUNIT,
    ceilingHeight: ceil * FRACUNIT,
    floorPic: 'FLOOR0_1',
    ceilingPic: 'CEIL1_1',
    lightLevel: 160,
    special: 0,
    tag: 1,
    index: 0,
    thingList: null,
    specialData: null,
    soundX,
    soundY,
    soundOrg: { x: soundX, y: soundY },
    soundTarget: null,
    soundTraversed: 0,
    validCount: 0,
    blockBox: [0, 0, 0, 0],
    lineIndices: [],
  };
}

function recordSounds(): {
  calls: { origin: SoundOrigin | null; sfx: string }[];
  stops: SoundOrigin[];
  restore: () => void;
} {
  const calls: { origin: SoundOrigin | null; sfx: string }[] = [];
  const stops: SoundOrigin[] = [];
  const b: SoundBackend = {
    startSound(origin, sfx) { calls.push({ origin, sfx }); },
    stopSound(origin) { stops.push(origin); },
    changeMusic() {},
    stopMusic() {},
  };
  setSoundBackend(b);
  return { calls, stops, restore: () => setSoundBackend(null) };
}

// ---------------------------------------------------------------------------
// 1. SFX Channel Management & Spatialization
// ---------------------------------------------------------------------------

test('1-sound-per-origin cancels chainsaw pileup & preserves separate origins', () => {
  const engine = new SfxChannelEngine();
  const voices: MockVoice[] = [];
  const factory = makeVoiceFactory(voices);
  const playerMo: SoundOrigin = { x: 0, y: 0, player: {} };
  const monsterA: SoundOrigin = { x: 100 * FRACUNIT, y: 0 };
  const monsterB: SoundOrigin = { x: -100 * FRACUNIT, y: 0 };

  // 14 overlapping chainsaw idle triggers on player.mo -> strictly 1 active channel!
  for (let i = 0; i < 14; i++) {
    assert.equal(engine.startSound(playerMo, 'sfx_sawidl', () => true, factory), true);
  }
  assert.equal(engine.activeCount, 1);
  assert.equal(voices.length, 14);
  for (let i = 0; i < 13; i++) assert.equal(voices[i].stopped, true);
  assert.equal(voices[13].stopped, false);

  // Distinct origins coexist alongside player.mo.
  assert.equal(engine.startSound(monsterA, 'sfx_posit1', () => true, factory), true);
  assert.equal(engine.startSound(monsterB, 'sfx_bgsit1', () => true, factory), true);
  assert.equal(engine.activeCount, 3);

  // New sound on monsterA replaces ONLY monsterA's channel.
  const prevA = voices[14];
  assert.equal(engine.startSound(monsterA, 'sfx_popain', () => true, factory), true);
  assert.equal(prevA.stopped, true);
  assert.equal(voices[13].stopped, false);
  assert.equal(voices[15].stopped, false);
  assert.equal(engine.activeCount, 3);

  // null origins (non-singularity) do NOT cancel each other.
  assert.equal(engine.startSound(null, 'sfx_wpnup', () => true, factory), true);
  assert.equal(engine.startSound(null, 'sfx_barexp', () => true, factory), true);
  assert.equal(engine.activeCount, 5);
});

test('global singularity enforces single channel for sfx_itemup and sfx_tink', () => {
  const engine = new SfxChannelEngine();
  const voices: MockVoice[] = [];
  const factory = makeVoiceFactory(voices);

  for (let i = 0; i < 5; i++) {
    assert.equal(engine.startSound(null, 'sfx_itemup', () => true, factory), true);
  }
  assert.equal(engine.activeCount, 1);
  for (let i = 0; i < 4; i++) assert.equal(voices[i].stopped, true);
  assert.equal(voices[4].stopped, false);

  // sfx_tink coexists with sfx_itemup, but second sfx_tink replaces the first.
  assert.equal(engine.startSound(null, 'sfx_tink', () => true, factory), true);
  assert.equal(engine.activeCount, 2);
  assert.equal(engine.startSound(null, 'sfx_tink', () => true, factory), true);
  assert.equal(engine.activeCount, 2);
  assert.equal(voices[4].stopped, false); // sfx_itemup untouched
  assert.equal(voices[5].stopped, true);  // first sfx_tink stopped
  assert.equal(voices[6].stopped, false); // second sfx_tink active
});

test('"0" / "sfx_None" / empty / missing-lump guard never stops existing origin sound', () => {
  const engine = new SfxChannelEngine();
  const voices: MockVoice[] = [];
  const factory = makeVoiceFactory(voices);
  const monster: SoundOrigin = { x: 100 * FRACUNIT, y: 0 };

  assert.equal(engine.startSound(monster, 'sfx_posact', () => true, factory), true);
  assert.equal(engine.activeCount, 1);

  for (const bad of ['', '0', 'sfx_None', 'sfx_', 'invalid']) {
    assert.equal(isValidSfxName(bad), false);
    assert.equal(engine.startSound(monster, bad, () => true, factory), false);
  }
  // Missing lump in WAD also must not interrupt active channel.
  assert.equal(engine.startSound(monster, 'sfx_missing', () => false, factory), false);

  assert.equal(engine.activeCount, 1);
  assert.equal(voices[0].stopped, false);

  // Confirm all real mobjInfo "0" sentinels are rejected.
  let zeroCount = 0;
  for (const mi of mobjInfo) {
    for (const f of [mi.seeSound, mi.attackSound, mi.painSound, mi.deathSound, mi.activeSound]) {
      if (f === '0') {
        zeroCount++;
        assert.equal(isValidSfxName(f), false);
      }
    }
  }
  assert.ok(zeroCount >= 15, `expected >= 15 "0" sentinels in mobjInfo, got ${zeroCount}`);
});

test('dx === 0 && dy === 0 produces exact center pan (0) for rockets/plasma at any yaw', () => {
  const rocketOrigin: SoundOrigin = { x: 300 * FRACUNIT, y: -400 * FRACUNIT };
  for (const angle of [0, ANG90 / 2, ANG90, ANG180, ANG270, 0x12345678]) {
    const sp = computeSpatialParams(rocketOrigin, { x: 300, y: -400, angle }, false);
    assert.equal(sp.audible, true);
    assert.equal(sp.vol, 1);
    assert.equal(sp.pan, 0);
  }
});

test('S_STEREO_SWING bounds pan to +-0.75 (96/128) and correct L/R polarity', () => {
  const listener = { x: 0, y: 0, angle: 0 }; // facing East (+X)
  // North (+Y) is 90 deg CCW -> player's LEFT -> negative pan (-0.75).
  const left = computeSpatialParams({ x: 0, y: 400 * FRACUNIT }, listener, false);
  assert.ok(Math.abs(left.pan - -S_STEREO_SWING) < 1e-9, `left pan ${left.pan}`);
  assert.equal(S_STEREO_SWING, 0.75);

  // South (-Y) is 90 deg CW -> player's RIGHT -> positive pan (+0.75).
  const right = computeSpatialParams({ x: 0, y: -400 * FRACUNIT }, listener, false);
  assert.ok(Math.abs(right.pan - S_STEREO_SWING) < 1e-9, `right pan ${right.pan}`);

  // Sweep 360 degrees: pan never exceeds +-0.75.
  for (let deg = 0; deg < 360; deg += 5) {
    const rad = (deg * Math.PI) / 180;
    const sp = computeSpatialParams(
      { x: Math.cos(rad) * 500 * FRACUNIT, y: Math.sin(rad) * 500 * FRACUNIT },
      listener,
      false,
    );
    assert.ok(Math.abs(sp.pan) <= 0.75 + 1e-9, `pan ${sp.pan} exceeded +-0.75 at ${deg} deg`);
  }
});

test('S_UpdateSounds updates live gain/pan, culls past 1200, and tracks live teleport pos', () => {
  const engine = new SfxChannelEngine();
  const voices: MockVoice[] = [];
  const factory = makeVoiceFactory(voices);
  const playerMo = { x: 0, y: 0, angle: 0 };
  const origin: SoundOrigin = { x: 300 * FRACUNIT, y: 0 };

  engine.updateSounds(playerMo);
  assert.equal(engine.startSound(origin, 'sfx_doropn', () => true, factory), true);
  assert.ok(Math.abs(voices[0].vol - 0.9) < 1e-6);
  assert.ok(Math.abs(voices[0].pan) < 1e-6);

  // Turn player 90 deg CCW (North): origin to East is now on the player's RIGHT (+0.75).
  playerMo.angle = ANG90;
  engine.updateSounds(playerMo);
  assert.ok(Math.abs(voices[0].pan - 0.75) < 1e-6, `expected +0.75, got ${voices[0].pan}`);

  // Move origin farther away (800 units): vol = (1200 - 800) / 1000 = 0.4.
  origin.x = 800 * FRACUNIT;
  engine.updateSounds(playerMo);
  assert.ok(Math.abs(voices[0].vol - 0.4) < 1e-6);

  // Move origin past S_CLIPPING_DIST (1300 units): culled and stopped!
  origin.x = 1300 * FRACUNIT;
  engine.updateSounds(playerMo);
  assert.equal(voices[0].stopped, true);
  assert.equal(engine.activeCount, 0);

  // Mid-tic teleport: playerMo moves to (3000, 3000) BEFORE updateSounds is called again;
  // arrival dstFog at (3020, 3000) must read live playerMo position and play loudly!
  playerMo.x = 3000 * FRACUNIT;
  playerMo.y = 3000 * FRACUNIT;
  const dstFog: SoundOrigin = { x: 3020 * FRACUNIT, y: 3000 * FRACUNIT };
  assert.equal(engine.startSound(dstFog, 'sfx_telept', () => true, factory), true);
  assert.equal(voices[1].vol, 1);
});

test('8-channel cap with vanilla priority/distance stealing', () => {
  const engine = new SfxChannelEngine();
  const voices: MockVoice[] = [];
  const factory = makeVoiceFactory(voices);
  engine.setListener(0, 0, 0);

  // Fill 8 channels with distant low-priority monster idle growls (prio 120).
  for (let i = 0; i < MAX_SFX_CHANNELS; i++) {
    const o: SoundOrigin = { x: (200 + i * 100) * FRACUNIT, y: 0 };
    assert.equal(engine.startSound(o, 'sfx_posact', () => true, factory), true);
  }
  assert.equal(engine.activeCount, 8);

  // A close high-priority shotgun blast (prio 64, vol 1) steals the farthest/lowest-priority growl (i=7).
  const playerMo: SoundOrigin = { x: 0, y: 0, player: {} };
  assert.equal(engine.startSound(playerMo, 'sfx_shotgn', () => true, factory), true);
  assert.equal(engine.activeCount, 8);
  assert.equal(voices[7].stopped, true);
  assert.equal(voices[8].stopped, false);

  // Reset and fill all 8 channels with highest-priority death cries (prio 32, vol 1).
  engine.stopAll();
  voices.length = 0;
  for (let i = 0; i < MAX_SFX_CHANNELS; i++) {
    assert.equal(engine.startSound({ x: 50 * FRACUNIT, y: 0 }, 'sfx_pldeth', () => true, factory), true);
  }
  // Low-priority distant growl must be dropped rather than stealing a death cry.
  assert.equal(engine.startSound({ x: 600 * FRACUNIT, y: 0 }, 'sfx_posact', () => true, factory), false);
  assert.equal(engine.activeCount, 8);
  for (const v of voices) assert.equal(v.stopped, false);

  // Equal priority (prio 32, vol 1) steals the oldest channel (index 0).
  assert.equal(engine.startSound({ x: 50 * FRACUNIT, y: 0 }, 'sfx_telept', () => true, factory), true);
  assert.equal(voices[0].stopped, true);
  assert.equal(engine.activeCount, 8);
});

test('E1M8 (gamemap == 8) bypasses 1200 cutoff with 15/127 volume floor & S_Start resets channels', () => {
  assert.equal(isBossMap('E1M8'), true);
  assert.equal(isBossMap('E2M8'), true);
  assert.equal(isBossMap('MAP08'), true);
  assert.equal(isBossMap('E1M1'), false);

  const engine = new SfxChannelEngine();
  const voices: MockVoice[] = [];
  const factory = makeVoiceFactory(voices);
  engine.setListener(0, 0, 0);

  engine.start('E1M1');
  assert.equal(engine.startSound({ x: 2500 * FRACUNIT, y: 0 }, 'sfx_brssit', () => true, factory), false);

  engine.start('E1M8');
  assert.equal(engine.startSound({ x: 2500 * FRACUNIT, y: 0 }, 'sfx_brssit', () => true, factory), true);
  assert.ok(Math.abs(voices[0].vol - S_E1M8_MIN_VOL) < 1e-9);

  // S_Start() for next level stops all active channels from previous level.
  engine.start('E1M2');
  assert.equal(voices[0].stopped, true);
  assert.equal(engine.activeCount, 0);
});

test('P_RemoveMobj calls S_StopSound(mo)', () => {
  const rec = recordSounds();
  try {
    G_LoadLevel(wad, 'E1M1', 2);
    const mo = P_SpawnMobj(0, 0, ONFLOORZ, MT.MT_POSSESSED);
    P_RemoveMobj(mo);
    assert.ok(rec.stops.includes(mo), 'P_RemoveMobj must call S_StopSound(mo)');
  } finally {
    rec.restore();
  }
});

test('DMX lump header bounds checks & mix gain calibration constants', () => {
  assert.equal(decodeDmxSound(new Uint8Array(0)), null);
  assert.equal(decodeDmxSound(new Uint8Array(7)), null);
  // Wrong format (format = 2 instead of 3)
  const badFmt = new Uint8Array(64);
  new DataView(badFmt.buffer).setUint16(0, 2, true);
  new DataView(badFmt.buffer).setUint16(2, 11025, true);
  new DataView(badFmt.buffer).setUint32(4, 48, true);
  assert.equal(decodeDmxSound(badFmt), null);
  // Zero samples
  const zeroLen = new Uint8Array(16);
  new DataView(zeroLen.buffer).setUint16(0, 3, true);
  new DataView(zeroLen.buffer).setUint16(2, 11025, true);
  new DataView(zeroLen.buffer).setUint32(4, 0, true);
  assert.equal(decodeDmxSound(zeroLen), null);

  // Real DSPISTOL lump from doom1.wad
  const pistol = decodeDmxSound(wad.lump('DSPISTOL'));
  assert.ok(pistol !== null);
  assert.equal(pistol.sampleRate, 11025);
  assert.ok(pistol.samples.length > 100);
  for (const s of pistol.samples) assert.ok(s >= -1 && s <= 1);

  // Calibrated SFX:Music base gain ratio preserved
  assert.equal(SFX_BASE_GAIN, 0.45);
  assert.equal(MUSIC_BASE_GAIN, 0.8);
});

// ---------------------------------------------------------------------------
// 2. World & Combat SFX
// ---------------------------------------------------------------------------

test('T_MoveFloor emits sfx_stnmov every 8 tics and sfx_pstop on PastDest with stable soundOrg', () => {
  const rec = recordSounds();
  let t = 0;
  P_SetFloorEnv({ changeSector: () => false });
  P_SetFloorLevelTime(() => t);
  try {
    const sec = makeSector(64, 64, 0, 128);
    const floor: FloorMove = {
      thinker: { removed: false, tick: null },
      type: FloorType.RaiseFloor24,
      crush: false,
      sector: sec,
      direction: 1,
      newSpecial: 0,
      texture: sec.floorPic,
      floorDestHeight: 10 * FRACUNIT,
      speed: FRACUNIT,
    };
    sec.specialData = floor;

    for (t = 0; t <= 10; t++) {
      T_MoveFloor(floor);
      if (floor.thinker.removed) break;
    }

    const stnmovs = rec.calls.filter((c) => c.sfx === 'sfx_stnmov');
    const pstops = rec.calls.filter((c) => c.sfx === 'sfx_pstop');
    assert.equal(stnmovs.length, 2, 'should trigger sfx_stnmov on t=0 and t=8');
    assert.equal(pstops.length, 1, 'should trigger sfx_pstop on PastDest');
    for (const c of rec.calls) assert.equal(c.origin, sec.soundOrg);
  } finally {
    rec.restore();
  }
});

test('T_MoveCeiling plays sfx_stnmov for loud crushers and sfx_pstop at SilentCrushAndRaise endpoints', () => {
  const rec = recordSounds();
  let t = 0;
  P_SetFloorEnv({ changeSector: () => false });
  P_SetCeilingLevelTime(() => t);
  try {
    // Loud crusher: sfx_stnmov every 8 tics, no sfx_pstop on reversal.
    const loudSec = makeSector(0, 0, 0, 18);
    const loud: Ceiling = {
      thinker: { removed: false, tick: null },
      type: CeilingType.CrushAndRaise,
      sector: loudSec,
      bottomHeight: 8 * FRACUNIT,
      topHeight: 18 * FRACUNIT,
      speed: CEILSPEED,
      crush: true,
      direction: -1,
      tag: 1,
      oldDirection: -1,
    };
    for (t = 0; t < 16; t++) T_MoveCeiling(loud);
    assert.equal(rec.calls.filter((c) => c.sfx === 'sfx_stnmov').length, 2);
    assert.equal(rec.calls.filter((c) => c.sfx === 'sfx_pstop').length, 0);
    for (const c of rec.calls) assert.equal(c.origin, loudSec.soundOrg);

    // Silent crusher: ZERO sfx_stnmov, plays sfx_pstop at bottom and top PastDest!
    rec.calls.length = 0;
    const silentSec = makeSector(0, 0, 0, 12);
    const silent: Ceiling = {
      thinker: { removed: false, tick: null },
      type: CeilingType.SilentCrushAndRaise,
      sector: silentSec,
      bottomHeight: 8 * FRACUNIT,
      topHeight: 12 * FRACUNIT,
      speed: CEILSPEED,
      crush: true,
      direction: -1,
      tag: 1,
      oldDirection: -1,
    };
    for (t = 0; t < 10; t++) T_MoveCeiling(silent);
    assert.equal(rec.calls.filter((c) => c.sfx === 'sfx_stnmov').length, 0);
    assert.equal(rec.calls.filter((c) => c.sfx === 'sfx_pstop').length, 2);
    for (const c of rec.calls) assert.equal(c.origin, silentSec.soundOrg);
  } finally {
    rec.restore();
  }
});

test('T_VerticalDoor plays sfx_doropn on obstruction bounce and RaiseIn5Mins', () => {
  const rec = recordSounds();
  try {
    // Bounce off obstruction
    P_SetFloorEnv({ changeSector: () => true });
    const sec = makeSector(0, 0, 0, 64);
    const door: VLDoor = {
      thinker: { removed: false, tick: null },
      type: DoorType.Normal,
      sector: sec,
      topHeight: 64 * FRACUNIT,
      speed: VDOORSPEED,
      direction: -1,
      topWait: 150,
      topCountdown: 0,
    };
    T_VerticalDoor(door);
    assert.equal(door.direction, 1);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].sfx, 'sfx_doropn');
    assert.equal(rec.calls[0].origin, sec.soundOrg);

    // RaiseIn5Mins
    rec.calls.length = 0;
    const door5: VLDoor = {
      ...door,
      type: DoorType.RaiseIn5Mins,
      direction: 2,
      topCountdown: 1,
    };
    T_VerticalDoor(door5);
    assert.equal(door5.direction, 1);
    assert.equal(door5.type, DoorType.Normal);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].sfx, 'sfx_doropn');
    assert.equal(rec.calls[0].origin, sec.soundOrg);
  } finally {
    rec.restore();
  }
});

test('Lifts play sfx_pstart on crush bounce and sfx_stnmov for RaiseAndChange / RaiseToNearestAndChange', () => {
  const rec = recordSounds();
  let t = 0;
  P_SetPlatLevelTime(() => t);
  try {
    // 1) Crush bounce on rising lift plays sfx_pstart
    P_SetFloorEnv({ changeSector: () => true });
    const sec = makeSector(0, 0, 0, 64);
    const plat: Plat = {
      thinker: { removed: false, tick: null },
      sector: sec,
      speed: PLATSPEED * 4,
      low: 0,
      high: 64 * FRACUNIT,
      wait: 105,
      count: 0,
      status: 0, // PlatStatus.Up
      oldStatus: 0,
      crush: false,
      tag: 1,
      type: PlatType.DownWaitUpStay,
    };
    T_PlatRaise(plat);
    assert.equal(plat.status, 1); // Down
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].sfx, 'sfx_pstart');
    assert.equal(rec.calls[0].origin, sec.soundOrg);

    // 2) EV_DoPlat(RaiseAndChange) emits sfx_stnmov on start AND every 8 tics while rising
    rec.calls.length = 0;
    P_SetFloorEnv({ changeSector: () => false });
    const front = makeSector(0, 0, 0, 128);
    const target = makeSector(50, 50, 0, 128);
    target.tag = 7;
    P_SetPlatLevel({ sectors: [front, target], lines: [], nodes: [], source: null as never });
    const line = { tag: 7, frontSector: front } as PLine;
    assert.equal(EV_DoPlat(line, PlatType.RaiseAndChange, 24), true);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].sfx, 'sfx_stnmov');
    assert.equal(rec.calls[0].origin, target.soundOrg);

    rec.calls.length = 0;
    const createdPlat = target.specialData as Plat;
    for (t = 0; t < 16; t++) T_PlatRaise(createdPlat);
    assert.equal(rec.calls.filter((c) => c.sfx === 'sfx_stnmov').length, 2);
  } finally {
    rec.restore();
  }
});

test('A_Punch is silent on miss and plays sfx_punch only on target hit', () => {
  const rec = recordSounds();
  let hitTarget: PMobj | null = null;
  P_SetPsprEnv({
    aimLineAttack: () => 0,
    lineAttack: () => {},
    lineTarget: () => hitTarget,
    spawnPlayerMissile: () => null as never,
    spawnMobj: () => null as never,
    damageMobj: () => {},
    noiseAlert: () => {},
  });
  try {
    const mo = { x: 0, y: 0, angle: 0 } as PMobj;
    const player = { mo, powers: [0, 0, 0, 0, 0, 0], readyWeapon: WP.wp_fist } as unknown as PPlayer;
    const psp = { state: 0, tics: 0, sx: 0, sy: 0 };

    // Miss: empty air / wall
    hitTarget = null;
    A_Punch(player, psp);
    assert.equal(rec.calls.length, 0, 'A_Punch must be silent when missing');

    // Hit: enemy target
    hitTarget = { x: 32 * FRACUNIT, y: 0 } as PMobj;
    A_Punch(player, psp);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].sfx, 'sfx_punch');
    assert.equal(rec.calls[0].origin, mo);
  } finally {
    rec.restore();
  }
});

test('A_PlayerScream gates sfx_pdiehi on commercial mode and E2-E4/Doom2 monster SFX fire', () => {
  const rec = recordSounds();
  let isCommercial = false;
  try {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const baseEnv = {
      players: () => [level.player, null, null, null],
      tryMove: () => false,
      takeSpecHits: () => [],
      useSpecialLine: () => false,
      aimLineAttack: () => 0,
      lineAttack: () => {},
      damageMobj: () => {},
      spawnMissile: () => null as never,
      spawnMobj: () => null as never,
      spawnPuff: () => {},
      radiusAttack: () => {},
      setThingPosition: () => {},
      unsetThingPosition: () => {},
      gameTic: () => 0,
      lines: () => level.sim.lines,
      commercial: () => isCommercial,
    };
    P_SetEnemyEnv(baseEnv);

    const playerMo = level.player.mo!;
    playerMo.health = -60;
    isCommercial = false;
    A_PlayerScream(playerMo);
    assert.equal(rec.calls.at(-1)?.sfx, 'sfx_pldeth');

    isCommercial = true;
    A_PlayerScream(playerMo);
    assert.equal(rec.calls.at(-1)?.sfx, 'sfx_pdiehi');

    // E2-E4 / Doom 2 monster action SFX
    const actor = P_SpawnMobj(playerMo.x + 20 * FRACUNIT, playerMo.y, ONFLOORZ, MT.MT_POSSESSED);
    actor.target = playerMo;
    actor.tracer = playerMo;

    const checks: [string, (m: PMobj) => void, string][] = [
      ['A_Hoof', A_Hoof, 'sfx_hoof'],
      ['A_Metal', A_Metal, 'sfx_metal'],
      ['A_BabyMetal', A_BabyMetal, 'sfx_bspwlk'],
      ['A_SkelWhoosh', A_SkelWhoosh, 'sfx_skeswg'],
      ['A_SkelFist', A_SkelFist, 'sfx_skepch'],
      ['A_FatRaise', A_FatRaise, 'sfx_manatk'],
      ['A_VileStart', A_VileStart, 'sfx_vilatk'],
      ['A_StartFire', A_StartFire, 'sfx_flamst'],
      ['A_FireCrackle', A_FireCrackle, 'sfx_flame'],
      ['A_VileAttack', A_VileAttack, 'sfx_barexp'],
    ];

    for (const [label, fn, expectedSfx] of checks) {
      rec.calls.length = 0;
      fn(actor);
      assert.ok(
        rec.calls.some((c) => c.sfx === expectedSfx && c.origin === actor),
        `${label} should emit ${expectedSfx} on actor, got ${JSON.stringify(rec.calls.map((c) => c.sfx))}`,
      );
    }
  } finally {
    rec.restore();
  }
});

// ---------------------------------------------------------------------------
// 3. Music Track Routing & OPL2/MUS Sequencer Fidelity (all 5 bugs)
// ---------------------------------------------------------------------------

test('Music track routing: D_INTROA (fallback D_INTRO), D_INTER, D_VICTOR, D_E1M*', () => {
  const doom1Has = (n: string) => wad.checkNumForName(n) >= 0;
  assert.equal(titleMusicFor(doom1Has), 'D_INTROA');
  assert.equal(titleMusicFor((n) => n === 'D_INTRO'), 'D_INTRO');
  assert.equal(intermissionMusicFor(doom1Has), 'D_INTER');
  assert.equal(finaleMusicFor(doom1Has), 'D_VICTOR');
  assert.equal(levelMusicFor('E1M1'), 'D_E1M1');
  assert.equal(levelMusicFor('E1M8'), 'D_E1M8');

  // Commercial Doom 2 fallback
  const doom2Has = (n: string) => ['MAP01', 'D_DM2TTL', 'D_DM2INT', 'D_READ_M'].includes(n);
  assert.equal(titleMusicFor(doom2Has), 'D_DM2TTL');
  assert.equal(intermissionMusicFor(doom2Has), 'D_DM2INT');
  assert.equal(finaleMusicFor(doom2Has), 'D_READ_M');
});

function renderScore(scoreBytes: number[], secs: number, loop = false) {
  const RATE = 44100;
  const player = new MusicPlayer(genmidiLump, RATE);
  const cap = player.enableCapture();
  player.play({ score: new Uint8Array(scoreBytes), instruments: [] }, loop);
  const out = new Float32Array(Math.floor(RATE * secs));
  for (let i = 0; i < out.length; i += 512) {
    player.generate(out.subarray(i, Math.min(i + 512, out.length)));
  }
  return { out, cap, player };
}

function rmsOf(buf: Float32Array, start = 0, end = buf.length): number {
  let s = 0;
  for (let i = start; i < end; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / Math.max(1, end - start));
}

test('MUS Fix #1: omitted Note-On velocity reuses per-channel lastVolume (not 100)', () => {
  // Ch 0: program 0 (single-voice FM piano), note 60 with explicit vol 32, delay 10,
  // release 60, note 62 with OMITTED velocity, delay 10, score end.
  const score = [
    0x40, 0x00, 0x00,         // ctrl 0 = inst 0
    0x90, 0x80 | 60, 32, 10,  // play note 60 vol=32, delay 10 ticks
    0x00, 60,                 // release note 60
    0x90, 62, 10,             // play note 62 (NO velocity byte!), delay 10 ticks
    0x60,                     // end
  ];
  const { cap } = renderScore(score, 0.25);

  // Carrier 0x43 writes for voice 0 (first note on v0, second note on v1 or v0).
  const carRegs = new Set([0x43, 0x44, 0x45, 0x4b, 0x4c, 0x4d, 0x53, 0x54, 0x55]);
  const carWrites = cap.filter((w) => carRegs.has(w.reg));
  assert.ok(carWrites.length >= 2, `expected >= 2 carrier writes, got ${carWrites.length}`);
  // Both notes must have identical carrier attenuation (for vol=32 -> 0x3f - ((50*256)>>9) = 38 = 0x26).
  assert.equal(carWrites[0].val & 0x3f, carWrites[1].val & 0x3f);
  assert.ok((carWrites[1].val & 0x3f) > 25, 'omitted velocity must preserve soft vol=32, not jump to 100');
});

test('MUS Fix #2: Controller 3 (Channel Volume) modulates sounding OPL voices in real time', () => {
  // Hold an organ/pad note on ch 0, swell volume 127 -> 60 -> 0 while held!
  const score = [
    0x40, 0x00, 19,           // inst 19 (Church Organ, sustained)
    0x90, 0x80 | 60, 127, 40, // hold note 60 at full vol for 40 ticks (~0.29s)
    0xc0, 0x03, 50, 40,       // ctrl 3 (ch vol) = 50 for 40 ticks
    0xc0, 0x03, 0, 40,        // ctrl 3 (ch vol) = 0 (silent) for 40 ticks
    0x60,
  ];
  const { out, cap } = renderScore(score, 0.9);

  // Confirm live 0x40+cSlot updates happened across 3 distinct levels.
  const carWrites = cap.filter((w) => w.reg === 0x43);
  assert.ok(carWrites.length >= 3, `expected >=3 live carrier volume writes, got ${carWrites.length}`);
  assert.equal(carWrites[0].val & 0x3f, 0);    // vol 127 -> 0 attenuation
  assert.ok((carWrites[1].val & 0x3f) > 15);   // vol 50 -> mid attenuation
  assert.equal(carWrites.at(-1)!.val & 0x3f, 0x3f); // vol 0 -> max attenuation

  // Confirm actual rendered PCM RMS drops from loud -> mid -> quiet!
  const seg1 = rmsOf(out, 2000, 11000);
  const seg2 = rmsOf(out, 15000, 23000);
  const seg3 = rmsOf(out, 28000, 36000);
  assert.ok(seg1 > seg2 * 1.5, `expected seg1 (${seg1}) > 1.5*seg2 (${seg2})`);
  assert.ok(seg2 > seg3 * 3, `expected seg2 (${seg2}) > 3*seg3 (${seg3})`);
  assert.ok(seg3 < 0.005, `expected near-silent seg3, got ${seg3}`);
});

test('MUS Fix #3: Stolen active OPL voice emits key-off before key-on and retriggers Attack', () => {
  // Find a fast-decaying single-voice patch (e.g. inst 12 Marimba or 13 Xylophone or 45 Pizzicato).
  const pluckInst = 12; // Marimba: fast decay to 0 while key held
  const score: number[] = [
    0x41, 0x00, pluckInst, // ch 1 = pluck
    0x40, 0x00, pluckInst, // ch 0 = pluck
  ];
  // Fill all 9 OPL voices on ch 1 (held, never released) so they decay to silence!
  for (let i = 0; i < 9; i++) {
    score.push(0x11, 0x80 | (48 + i), 127);
  }
  // Wait 90 ticks (~0.64s) for all 9 voices to decay nearly silent while STILL HELD!
  score[score.length - 3] |= 0x80;
  score.push(90);

  // Now strike a loud note on ch 0 (must STEAL an active voice from ch 1!) and hold 35 ticks.
  score.push(0x90, 0x80 | 64, 127, 35);
  score.push(0x60);

  const { out, cap } = renderScore(score, 0.95);

  // Check that the stolen channel (voice 8 = highest ch/latest voice) received key-off (bit5=0)
  // at an earlier sample timestamp than key-on (bit5=1) during the steal around t ~ 28350!
  const stealStartSample = Math.floor((90 / 140) * 44100);
  const b8After = cap.filter((w) => w.reg === 0xb8 && w.t >= stealStartSample - 500);
  const keyOff = b8After.find((w) => (w.val & 0x20) === 0);
  const keyOn = b8After.find((w) => (w.val & 0x20) !== 0 && keyOff && w.t > keyOff.t);
  assert.ok(keyOff, 'stolen voice must receive explicit key-off');
  assert.ok(keyOn, 'stolen voice must receive key-on AFTER key-off on a later sample');

  // Verify the re-attacked audio after the steal is dramatically louder than just before!
  const beforeStealRms = rmsOf(out, stealStartSample - 4000, stealStartSample - 200);
  const afterStealRms = rmsOf(out, stealStartSample + 200, stealStartSample + 4000);
  assert.ok(
    afterStealRms > beforeStealRms * 3 && afterStealRms > 0.02,
    `stolen voice must retrigger Attack: before=${beforeStealRms.toFixed(5)} after=${afterStealRms.toFixed(5)}`,
  );
});

test('MUS Fix #4: Additive/AM GENMIDI patches (feedback & 1) scale modulator attenuation (0x40)', () => {
  // Confirm inst 89 (Warm Pad) in doom1.wad is additive (feedback & 1) with mod.level === 0.
  const inst89 = genmidiInstruments[89];
  assert.ok((inst89.voices[0].feedback & 1) === 1);
  assert.equal(inst89.voices[0].mod.level & 0x3f, 0);

  // Play soft note (vol=30) on inst 89, then fade channel volume to 0!
  const score = [
    0x40, 0x00, 89,
    0x90, 0x80 | 60, 30, 30,
    0xc0, 0x03, 0, 30,
    0x60,
  ];
  const { out, cap } = renderScore(score, 0.5);

  // Voice 0 modulator attenuation is reg 0x40, carrier is reg 0x43.
  const modWrites = cap.filter((w) => w.reg === 0x40);
  const carWrites = cap.filter((w) => w.reg === 0x43);
  assert.ok(modWrites.length >= 2, `expected >= 2 additive modulator volume writes, got ${modWrites.length}`);
  assert.equal(modWrites[0].val & 0x3f, carWrites[0].val & 0x3f, 'initial soft note must scale additive modulator');
  assert.equal(modWrites.at(-1)!.val & 0x3f, 0x3f, 'ctrl 3 = 0 must silence additive modulator too');

  // Confirm rendered PCM actually goes silent when ctrl 3 = 0 (not leaking unscaled modulator!).
  const fadedRms = rmsOf(out, Math.floor(0.28 * 44100), Math.floor(0.45 * 44100));
  assert.ok(fadedRms < 0.005, `additive voice leaked modulator audio after fade: rms=${fadedRms}`);
});

test('MUS Fix #5: DMX default vol 127, loop reset, MUS system events (10/11/14), and pause/resume', () => {
  // 1) DMX default channel volume = 127 -> note velocity 127 yields carVol attenuation 0!
  const defScore = [
    0x40, 0x00, 0,
    0x90, 0x80 | 60, 127, 10,
    0x60,
  ];
  const { cap: defCap } = renderScore(defScore, 0.1);
  const firstCar = defCap.find((w) => w.reg === 0x43);
  assert.ok(firstCar);
  assert.equal(firstCar.val & 0x3f, 0, 'DMX default channel vol 127 must produce 0 attenuation at vel 127');

  // 2) Loop reset: mutate vol/pitch/lastVolume before score-end, verify loop 2 restores defaults!
  const loopScore = [
    0x40, 0x00, 0,
    0x90, 60, 8,            // omitted velocity -> uses default lastVolume=127 & volume=127 -> carVol=0!
    0x40, 0x03, 15,         // drop ch volume to 15
    0x20, 255,              // bend pitch all the way up
    0x90, 0x80 | 60, 20, 8, // set lastVolume=20 (soft, bent note)
    0x60,                   // score end -> loops back!
  ];
  const { cap: loopCap } = renderScore(loopScore, 0.25, true);
  // First note of loop 1 and first note of loop 2 (on any voice's carrier 0x40+cSlot)
  // must BOTH have carrier attenuation 0 (reset volume=127 & lastVolume=127) and unbent pitch!
  const carRegs = new Set([0x43, 0x44, 0x45, 0x4b, 0x4c, 0x4d, 0x53, 0x54, 0x55]);
  const zeroAttenWrites = loopCap.filter((w) => carRegs.has(w.reg) && (w.val & 0x3f) === 0);
  assert.ok(zeroAttenWrites.length >= 2, `expected loop 2 to reset volume/lastVolume to 127, got ${zeroAttenWrites.length}`);
  // Pitch bend reset: loop 1 emits (0) unbent note 1, (1) bendChannel on note 1, (2) bent note 2;
  // then loop 2 emits (3) unbent note 1 matching (0)!
  const a0Writes = loopCap.filter((w) => w.reg >= 0xa0 && w.reg <= 0xa8);
  assert.ok(a0Writes.length >= 4);
  assert.notEqual(a0Writes[1].val, a0Writes[0].val, 'pitch bend should shift note 1');
  assert.equal(a0Writes[3].val, a0Writes[0].val, 'loop 2 must reset pitch bend to 0');

  // 3) MUS system events: 11 (All Notes Off), 10 (All Sounds Off), 14 (Reset All Controllers)
  const sysScore = [
    0x40, 0x00, 19,           // sustained organ
    0x90, 0x80 | 60, 127, 25, // play note 60
    0xb0, 10, 25,             // type 3 (system event) ch 0, sys=10 (All Sounds Off), delay 25
    0x90, 0x80 | 64, 127, 25, // play note 64
    0x40, 0x03, 10,           // lower vol to 10
    0x20, 240,                // bend pitch
    0xb0, 14, 10,             // sys=14 (Reset All Controllers -> vol=127, pitch=0)
    0xb0, 11, 10,             // sys=11 (All Notes Off)
    0x60,
  ];
  const { out: sysOut, cap: sysCap } = renderScore(sysScore, 0.75);
  // After All Sounds Off (25..50 ticks), output must drop immediately to near zero!
  const silencedRms = rmsOf(sysOut, Math.floor((30 / 140) * 44100), Math.floor((48 / 140) * 44100));
  assert.ok(silencedRms < 0.005, `All Sounds Off (sys=10) must mute immediately, got rms=${silencedRms}`);
  // Reset All Controllers (sys=14) must restore attenuation 0 on the held note!
  const resetVolWrites = sysCap.filter((w) => carRegs.has(w.reg) && (w.val & 0x3f) === 0);
  assert.ok(resetVolWrites.length >= 3, 'sys=14 must restore channel volume to 127 on held voice');

  // 4) Pause / resume freezes playback cleanly
  const player = new MusicPlayer(genmidiLump, 44100);
  player.play(parseMus(wad.lump('D_E1M1'))!, true);
  const chunk = new Float32Array(2048);
  player.generate(chunk);
  assert.ok(rmsOf(chunk) > 0.001);
  player.pause();
  player.generate(chunk);
  assert.equal(rmsOf(chunk), 0);
  player.resume();
  player.generate(chunk);
  assert.ok(rmsOf(chunk) > 0.001);
});

test('Real doom1.wad MUS tracks render cleanly without NaN/clipping', () => {
  for (const name of ['D_INTROA', 'D_E1M1', 'D_E1M2', 'D_E1M3', 'D_E1M8', 'D_INTER', 'D_VICTOR']) {
    const mus = parseMus(wad.lump(name));
    assert.ok(mus, `failed to parse ${name}`);
    const player = new MusicPlayer(genmidiLump, 44100);
    player.play(mus, false);
    const out = new Float32Array(44100 * 3);
    for (let i = 0; i < out.length; i += 4096) {
      player.generate(out.subarray(i, Math.min(i + 4096, out.length)));
    }
    let rms = 0;
    for (const s of out) {
      assert.ok(Number.isFinite(s), `${name} produced non-finite sample`);
      rms += s * s;
    }
    rms = Math.sqrt(rms / out.length);
    assert.ok(rms > 0.003, `${name} RMS too low: ${rms}`);
  }
});
