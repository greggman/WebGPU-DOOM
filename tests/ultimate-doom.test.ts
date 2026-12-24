// Automated test suite for Ultimate DOOM (DOOM.WAD) engine parity,
// Bring-Your-Own-WAD (IWAD/PWAD) composition, IndexedDB persistence,
// WAD loader UI, and non-shareware Render Pack fallback.
//
// 100% self-contained: uses bundled doom1.wad (Shareware v1.9) and synthetic
// in-memory WAD/PWAD fixtures — zero copyrighted commercial WAD files required.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  Wad,
  MAX_WAD_BYTES,
  readWadHeader,
  detectGameMode,
  availableEpisodes,
  validatePlayableWad,
  inspectWad,
  type WadInfo,
} from '../src/wad.js';
import {
  createMemoryWadStore,
  formatWadSize,
  loadInitialWad,
  resetToSharewareWad,
  clearStoredPwads,
  sanitizeWadFileName,
  storeUserWadBuffer,
  urlWithoutSharewareBypass,
  validateWadPayloads,
} from '../src/wad-store.js';
import { wireWadUI, type WadUIController } from '../src/wad-ui.js';
import { initSpriteDefs } from '../src/sprites.js';
import { spriteTextures } from '../src/things.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import { P_UseSpecialLine } from '../src/p_spec.js';
import { P_ConsumeGeoDirty } from '../src/p_switch.js';
import { P_SpawnMobj } from '../src/p_mobj.js';
import { A_BossDeath } from '../src/p_enemy.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { MT } from '../src/info.js';
import { skyTextureName } from '../src/level.js';
import { levelTitle } from '../src/automap.js';
import { createIntermission, nextMapName, parTimeForMap, wiLumps } from '../src/wi_stuff.js';
import { createFinale, finaleFlats, finaleLumps, E3TEXT, E4TEXT } from '../src/f_finale.js';
import { E4_FALLBACK_MUSIC, levelMusicFor } from '../src/sound.js';
import { attractStep } from '../src/attract.js';
import { Menu, menuLumps, SHAREWARE_NOTICE, type MenuHooks } from '../src/m_menu.js';
import { setSoundBackend } from '../src/s_sound.js';
import { decodePatch, type IndexedImage } from '../src/patch.js';
import { fontLumps } from '../src/st_stuff.js';
import {
  HD_ENTRY_FLOATS,
  UpscaledPackLoader,
  loadAndPackUpscaledLayered,
} from '../src/upscaled.js';
import {
  PbrPackLoader,
  loadAndPackPbrLayered,
} from '../src/pbr.js';
import { AssetFetchGate } from '../src/asset-fetch.js';

// ---- Synthetic WAD / PWAD binary builder -----------------------------------

interface RawLump {
  name: string;
  data: Uint8Array;
}

function buildWadBuffer(magic: 'IWAD' | 'PWAD', lumps: readonly RawLump[]): ArrayBuffer {
  let payloadBytes = 0;
  for (const l of lumps) payloadBytes += l.data.byteLength;
  const dirOfs = 12 + payloadBytes;
  const totalBytes = dirOfs + lumps.length * 16;
  const buf = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  for (let i = 0; i < 4; i++) bytes[i] = magic.charCodeAt(i);
  view.setInt32(4, lumps.length, true);
  view.setInt32(8, dirOfs, true);

  let pos = 12;
  for (let i = 0; i < lumps.length; i++) {
    const l = lumps[i];
    if (l.data.byteLength > 0) bytes.set(l.data, pos);
    const e = dirOfs + i * 16;
    view.setInt32(e, pos, true);
    view.setInt32(e + 4, l.data.byteLength, true);
    const upper = l.name.toUpperCase().slice(0, 8);
    for (let c = 0; c < upper.length; c++) bytes[e + 8 + c] = upper.charCodeAt(c);
    pos += l.data.byteLength;
  }
  return buf;
}

const EMPTY = new Uint8Array(0);
const MAP_SUBLUMPS = [
  'THINGS', 'LINEDEFS', 'SIDEDEFS', 'VERTEXES', 'SEGS',
  'SSECTORS', 'NODES', 'SECTORS', 'REJECT', 'BLOCKMAP',
] as const;

const doom1Raw = readFileSync('./doom1.wad');
const doom1Buf: ArrayBuffer = doom1Raw.buffer.slice(
  doom1Raw.byteOffset,
  doom1Raw.byteOffset + doom1Raw.byteLength,
) as ArrayBuffer;
const doom1Wad = new Wad(doom1Buf);

/** Copy a real map's 10 sub-lumps from doom1.wad under a target map marker (e.g. E4M6). */
function cloneMapLumps(
  srcWad: Wad,
  srcMap: string,
  dstMap: string,
  mutate?: (sublumps: Map<string, Uint8Array>) => void,
): RawLump[] {
  const baseIdx = srcWad.getNumForName(srcMap);
  const map = new Map<string, Uint8Array>();
  for (let i = 0; i < MAP_SUBLUMPS.length; i++) {
    const name = MAP_SUBLUMPS[i];
    const src = srcWad.lumpNum(baseIdx + 1 + i);
    const copy = new Uint8Array(src.byteLength);
    copy.set(src);
    map.set(name, copy);
  }
  if (mutate) mutate(map);
  const out: RawLump[] = [{ name: dstMap, data: EMPTY }];
  for (const name of MAP_SUBLUMPS) out.push({ name, data: map.get(name)! });
  return out;
}

/** Build a synthetic standalone retail/registered/shareware IWAD with minimal required markers. */
function buildSyntheticIwad(extraLumps: readonly RawLump[]): ArrayBuffer {
  return buildWadBuffer('IWAD', [
    { name: 'PLAYPAL', data: new Uint8Array(768) },
    { name: 'COLORMAP', data: new Uint8Array(256 * 34) },
    { name: 'PNAMES', data: new Uint8Array(4) },
    { name: 'TEXTURE1', data: new Uint8Array(4) },
    { name: 'S_START', data: EMPTY },
    { name: 'S_END', data: EMPTY },
    ...extraLumps,
  ]);
}

/** Every lump of a loaded WAD, in directory order, as RawLumps (copies). */
function wadLumps(wad: Wad): RawLump[] {
  return wad.lumps.map((l, i) => ({ name: l.name, data: wad.lumpNum(i).slice() }));
}

/**
 * A decodable retail-shaped IWAD: doom1.wad's real payloads plus E2M1/E3M1/E4M1
 * cloned from E1M1, so it passes both name-level and payload validation.
 */
function buildPlayableRetailIwad(): ArrayBuffer {
  return buildWadBuffer('IWAD', [
    ...wadLumps(doom1Wad),
    ...cloneMapLumps(doom1Wad, 'E1M1', 'E2M1'),
    ...cloneMapLumps(doom1Wad, 'E1M1', 'E3M1'),
    ...cloneMapLumps(doom1Wad, 'E1M1', 'E4M1'),
  ]);
}

function makeDummyPatch(w = 32, h = 16): IndexedImage {
  return {
    width: w,
    height: h,
    leftOffset: 0,
    topOffset: 0,
    data: new Uint8Array(w * h * 2),
  };
}

function writeAscii8(bytes: Uint8Array, offset: number, text: string): void {
  const upper = text.toUpperCase();
  for (let i = 0; i < 8; i++) {
    bytes[offset + i] = i < upper.length ? upper.charCodeAt(i) : 0;
  }
}

// ---- 1. WAD Header Validation, Edition Detection & PWAD Composition --------

test('readWadHeader and Wad reject corrupt, oversized, and out-of-bounds WAD buffers', () => {
  assert.throws(() => readWadHeader(new ArrayBuffer(8)), /too small/i);
  assert.throws(() => readWadHeader(buildWadBuffer('IWAD', []).slice(0, 11)), /too small/i);

  const badMagic = new ArrayBuffer(12);
  new Uint8Array(badMagic).set([0x4e, 0x4f, 0x50, 0x45]); // "NOPE"
  assert.throws(() => readWadHeader(badMagic), /not a WAD/i);

  // Directory offset past EOF
  const badDir = new ArrayBuffer(16);
  new Uint8Array(badDir).set([0x49, 0x57, 0x41, 0x44]); // "IWAD"
  const badDirView = new DataView(badDir);
  badDirView.setInt32(4, 1, true);
  badDirView.setInt32(8, 12, true); // needs 12 + 16 = 28 > 16
  assert.throws(() => readWadHeader(badDir), /invalid WAD directory offset/i);

  // Lump payload out of bounds
  const badLump = new ArrayBuffer(28);
  new Uint8Array(badLump).set([0x49, 0x57, 0x41, 0x44]);
  const v = new DataView(badLump);
  v.setInt32(4, 1, true);
  v.setInt32(8, 12, true);
  v.setInt32(12, 12, true); // pos
  v.setInt32(16, 9999, true); // size past EOF
  assert.throws(() => new Wad(badLump), /out of bounds/i);

  assert.equal(MAX_WAD_BYTES, 128 * 1024 * 1024);
});

test('detectGameMode, availableEpisodes, validatePlayableWad, and inspectWad classify all Doom editions', () => {
  // Bundled Shareware doom1.wad
  assert.equal(detectGameMode(doom1Wad), 'shareware');
  assert.deepEqual(availableEpisodes(doom1Wad), [1]);
  assert.deepEqual(validatePlayableWad(doom1Wad), { ok: true, gameMode: 'shareware' });
  const swInfo = inspectWad(doom1Wad, { source: 'bundled', fileName: 'doom1.wad' });
  assert.equal(swInfo.gameMode, 'shareware');
  assert.equal(swInfo.shortLabel, 'Shareware');
  assert.equal(swInfo.saveScopeKey, '', 'bundled shareware keeps default legacy save slot keys');

  // Registered (Episodes 1–3)
  const regWad = new Wad(buildSyntheticIwad([
    { name: 'E1M1', data: EMPTY },
    { name: 'E2M1', data: EMPTY },
    { name: 'E3M1', data: EMPTY },
  ]));
  assert.equal(detectGameMode(regWad), 'registered');
  assert.deepEqual(availableEpisodes(regWad), [1, 2, 3]);
  assert.deepEqual(validatePlayableWad(regWad), { ok: true, gameMode: 'registered' });
  const regInfo = inspectWad(regWad, { source: 'custom', fileName: 'DOOM.WAD' });
  assert.equal(regInfo.title, 'DOOM Registered (DOOM.WAD)');
  assert.equal(regInfo.shortLabel, 'DOOM (Ep 1-3)');
  assert.ok(regInfo.saveScopeKey.startsWith('registered:'));

  // Retail / Ultimate DOOM (Episodes 1–4)
  const retailWad = new Wad(buildSyntheticIwad([
    { name: 'E1M1', data: EMPTY },
    { name: 'E2M1', data: EMPTY },
    { name: 'E3M1', data: EMPTY },
    { name: 'E4M1', data: EMPTY },
  ]));
  assert.equal(detectGameMode(retailWad), 'retail');
  assert.deepEqual(availableEpisodes(retailWad), [1, 2, 3, 4]);
  assert.deepEqual(validatePlayableWad(retailWad), { ok: true, gameMode: 'retail' });
  const retailInfo = inspectWad(retailWad, { source: 'custom', fileName: 'DOOM.WAD' });
  assert.equal(retailInfo.title, 'The Ultimate DOOM (DOOM.WAD)');
  assert.equal(retailInfo.shortLabel, 'Ultimate DOOM');
  assert.equal(retailInfo.isFreedoom, false);
  assert.ok(retailInfo.saveScopeKey.startsWith('retail:'));
  assert.notEqual(retailInfo.saveScopeKey, swInfo.saveScopeKey);

  // Freedoom: Phase 1 (4-episode retail-compatible with FREEDOOM marker)
  const freedoomWad = new Wad(buildSyntheticIwad([
    { name: 'FREEDOOM', data: new Uint8Array([0x30, 0x2e, 0x31, 0x33]) },
    { name: 'E1M1', data: EMPTY },
    { name: 'E2M1', data: EMPTY },
    { name: 'E3M1', data: EMPTY },
    { name: 'E4M1', data: EMPTY },
  ]));
  const fdInfo = inspectWad(freedoomWad, { source: 'custom', fileName: 'freedoom1.wad' });
  assert.equal(fdInfo.gameMode, 'retail');
  assert.equal(fdInfo.isFreedoom, true);
  assert.equal(fdInfo.title, 'Freedoom: Phase 1 (freedoom1.wad)');
  assert.equal(fdInfo.shortLabel, 'Freedoom 1');

  // DOOM II (commercial MAP01 only) rejected with clear guidance
  const doom2Wad = new Wad(buildSyntheticIwad([{ name: 'MAP01', data: EMPTY }]));
  assert.equal(detectGameMode(doom2Wad), 'commercial');
  const d2Check = validatePlayableWad(doom2Wad);
  assert.equal(d2Check.ok, false);
  assert.match(d2Check.reason, /DOOM II.*not yet supported/i);

  // Missing required lump
  const brokenWad = new Wad(buildWadBuffer('IWAD', [{ name: 'E1M1', data: EMPTY }]));
  const brokenCheck = validatePlayableWad(brokenWad);
  assert.equal(brokenCheck.ok, false);
  assert.match(brokenCheck.reason, /missing required lump "PLAYPAL"/i);
});

test('Wad.compose overlays multiple PWADs on top of an IWAD (last lump wins, zero-copy views)', () => {
  const iwadBuf = buildSyntheticIwad([
    { name: 'E1M1', data: EMPTY },
    { name: 'DEMO1', data: new Uint8Array([1, 2, 3]) },
  ]);
  const pwad1 = buildWadBuffer('PWAD', [
    { name: 'DEMO1', data: new Uint8Array([10, 20, 30, 40]) },
    { name: 'E4M1', data: EMPTY },
  ]);
  const pwad2 = buildWadBuffer('PWAD', [
    { name: 'DEMO1', data: new Uint8Array([99, 98]) },
  ]);

  const composed = Wad.compose(iwadBuf, [pwad1, pwad2]);
  assert.equal(composed.magic, 'IWAD');
  assert.equal(composed.byteLength, iwadBuf.byteLength + pwad1.byteLength + pwad2.byteLength);
  assert.equal(detectGameMode(composed), 'retail', 'PWAD adding E4M1 upgrades detected game mode');
  assert.deepEqual([...composed.lump('demo1')], [99, 98], 'last PWAD wins case-insensitively');

  const info = inspectWad(composed, {
    source: 'bundled',
    fileName: 'doom1.wad',
    pwadNames: ['patch1.wad', 'patch2.wad'],
  });
  assert.deepEqual(info.pwadNames, ['patch1.wad', 'patch2.wad']);
  assert.match(info.saveScopeKey, /^retail:[0-9a-f]{16}$/, 'PWAD overlays get isolated save scope');
});

test('save scope is a content fingerprint: edits and overlay order change it, filenames do not', () => {
  const base = buildSyntheticIwad([{ name: 'E1M1', data: EMPTY }, { name: 'DATA', data: new Uint8Array([1, 2, 3, 4]) }]);
  // Same size, same lump count, same filename, one byte different.
  const edited = base.slice(0);
  const dataPos = new DataView(edited).getInt32(new DataView(edited).getInt32(8, true) + 7 * 16, true);
  new Uint8Array(edited)[dataPos] ^= 0xff;
  const scope = (iwad: ArrayBuffer, pwads: ArrayBuffer[] = [], name = 'DOOM.WAD', pwadNames: string[] = []): string =>
    inspectWad(Wad.compose(iwad, pwads), { source: 'custom', fileName: name, pwadNames }).saveScopeKey;

  assert.equal(scope(base), scope(base.slice(0)), 'fingerprint is stable for identical content');
  assert.equal(scope(base, [], 'DOOM.WAD'), scope(base, [], 'renamed.wad'), 'filename does not affect scope');
  assert.notEqual(scope(base), scope(edited), 'same-size edit gets its own save scope');

  const p1 = buildWadBuffer('PWAD', [{ name: 'A', data: new Uint8Array([1]) }]);
  const p2 = buildWadBuffer('PWAD', [{ name: 'A', data: new Uint8Array([2]) }]);
  assert.notEqual(scope(base, [p1, p2], 'DOOM.WAD', ['x.wad', 'y.wad']), scope(base, [p2, p1], 'DOOM.WAD', ['x.wad', 'y.wad']),
    'overlay order is part of the fingerprint');
  assert.notEqual(scope(base, [p1]), scope(base), 'adding an overlay changes the scope');

  assert.equal(inspectWad(doom1Wad, { source: 'bundled', fileName: 'doom1.wad' }).saveScopeKey, '',
    'unmodified bundled shareware keeps the legacy (empty) scope');
});

test('PWAD sprite namespaces merge with the IWAD (last wins, untouched IWAD sprites kept)', () => {
  const baseDefs = initSpriteDefs(doom1Wad);
  const trooA1 = doom1Wad.lump('TROOA1');
  const replacement = trooA1.slice();
  // PWAD with its own S_START/S_END replacing one Imp rotation.
  const pwad = buildWadBuffer('PWAD', [
    { name: 'S_START', data: EMPTY },
    { name: 'TROOA1', data: replacement },
    { name: 'S_END', data: EMPTY },
  ]);
  const merged = Wad.compose(doom1Buf, [pwad]);
  const defs = initSpriteDefs(merged);
  assert.equal(defs.size, baseDefs.size, 'every IWAD sprite is still defined');
  const pwadTroo = merged.checkNumForName('TROOA1');
  assert.equal(merged.lumps[pwadTroo].sourceIndex, 1);
  assert.equal(defs.get('TROO')!.frames[0].lump[0], pwadTroo, 'PWAD lump replaces the IWAD rotation');
  assert.equal(defs.get('TROO')!.frames[0].lump[1], doom1Wad.checkNumForName('TROOA2A8'), 'other rotations keep IWAD lumps');
  assert.equal(defs.get('POSS')!.frames[0].lump[0], doom1Wad.checkNumForName('POSSA1'), 'unrelated sprites keep IWAD lumps');

  // A same-named sprite lump outside any markers in a later PWAD also wins.
  const loose = Wad.compose(doom1Buf, [buildWadBuffer('PWAD', [{ name: 'TROOA1', data: replacement }])]);
  assert.equal(initSpriteDefs(loose).get('TROO')!.frames[0].lump[0], loose.checkNumForName('TROOA1'));
  assert.equal(spriteTextures(loose, initSpriteDefs(loose)).length, spriteTextures(doom1Wad, baseDefs).length);

  // A later source may turn an 8-rotation frame into a rot-0 frame and back.
  const rot0 = Wad.compose(doom1Buf, [buildWadBuffer('PWAD', [
    { name: 'S_START', data: EMPTY }, { name: 'TROOA0', data: replacement }, { name: 'S_END', data: EMPTY },
  ])]);
  const f = initSpriteDefs(rot0).get('TROO')!.frames[0];
  assert.equal(f.rotate, false);
  assert.ok(f.lump.every((l) => l === rot0.checkNumForName('TROOA0')));

  // Within a single source, mixing rot-0 and rotations is still malformed.
  const bad = Wad.compose(doom1Buf, [buildWadBuffer('PWAD', [
    { name: 'S_START', data: EMPTY },
    { name: 'XXXXA0', data: replacement },
    { name: 'XXXXA1', data: replacement },
    { name: 'S_END', data: EMPTY },
  ])]);
  assert.throws(() => initSpriteDefs(bad), /rotations and a rot=0 lump/);
});

test('corrupt core payloads (e.g. empty PNAMES override) are rejected before persisting and cleared at startup', async () => {
  const store = createMemoryWadStore();
  const mockFetch = (async () => new Response(doom1Buf.slice(0), { status: 200 })) as unknown as typeof fetch;

  assert.deepEqual(validateWadPayloads(doom1Wad), { ok: true });

  const emptyPnames = buildWadBuffer('PWAD', [{ name: 'PNAMES', data: EMPTY }]);
  const composed = Wad.compose(doom1Buf, [emptyPnames]);
  assert.equal(validatePlayableWad(composed).ok, true, 'name-only validation accepts it');
  const deep = validateWadPayloads(composed);
  assert.equal(deep.ok, false);

  const res = await storeUserWadBuffer(emptyPnames, 'broken.wad', { store, fetchImpl: mockFetch });
  assert.equal(res.ok, false);
  assert.deepEqual(await store.getPwads(), [], 'corrupt PWAD is never persisted');

  const shortPal = buildWadBuffer('PWAD', [{ name: 'PLAYPAL', data: new Uint8Array(768) }]);
  assert.equal((await storeUserWadBuffer(shortPal, 'pal.wad', { store, fetchImpl: mockFetch })).ok, false);

  // Already-persisted corrupt overlay (e.g. stored by an older build) is cleared on startup.
  store.pwads = [{ version: 1, fileName: 'broken.wad', data: emptyPnames, byteLength: emptyPnames.byteLength, savedAt: 1 }];
  const init = await loadInitialWad({ store, fetchImpl: mockFetch, search: '' });
  assert.equal(init.info.source, 'bundled');
  assert.deepEqual(init.info.pwadNames, []);
  assert.ok(init.warning && /reset to bundled/i.test(init.warning));
  assert.deepEqual(await store.getPwads(), []);
});

test('urlWithoutSharewareBypass strips only the ?wad=shareware recovery parameter', () => {
  assert.equal(urlWithoutSharewareBypass('https://x.test/index.html?wad=shareware'), 'https://x.test/index.html');
  assert.equal(urlWithoutSharewareBypass('https://x.test/?pp=crt&wad=Shareware#a'), 'https://x.test/?pp=crt#a');
  assert.equal(urlWithoutSharewareBypass('https://x.test/?pp=crt'), null);
  assert.equal(urlWithoutSharewareBypass('https://x.test/?wad=other'), null);
});

// ---- 2. Ultimate DOOM Engine Parity (E1M1 Courtyard Switch, Skies, E4 Bosses) ----

test('Ultimate DOOM skies, map titles, par times, and Episode 1–4 progression cover all 36 maps', () => {
  for (let m = 1; m <= 9; m++) {
    assert.equal(skyTextureName(`E1M${m}`), 'SKY1');
    assert.equal(skyTextureName(`E2M${m}`), 'SKY2');
    assert.equal(skyTextureName(`E3M${m}`), 'SKY3');
    assert.equal(skyTextureName(`E4M${m}`), 'SKY4');
    assert.notEqual(levelTitle(`E1M${m}`), `E1M${m}`, `missing title E1M${m}`);
    assert.notEqual(levelTitle(`E2M${m}`), `E2M${m}`, `missing title E2M${m}`);
    assert.notEqual(levelTitle(`E3M${m}`), `E3M${m}`, `missing title E3M${m}`);
    assert.notEqual(levelTitle(`E4M${m}`), `E4M${m}`, `missing title E4M${m}`);
    assert.equal(parTimeForMap(`E4M${m}`), 0, `Episode 4 map E4M${m} has no vanilla par time`);
  }
  assert.equal(levelTitle('E4M1'), 'E4M1: Hell Beneath');
  assert.equal(levelTitle('E4M8'), 'E4M8: Unto The Cruel');
  assert.equal(levelTitle('E4M9'), 'E4M9: Fear');

  // Episode 4 normal & secret routing
  assert.equal(nextMapName('E4M1', false), 'E4M2');
  assert.equal(nextMapName('E4M2', true), 'E4M9');
  assert.equal(nextMapName('E4M9', false), 'E4M3');
  assert.equal(nextMapName('E3M9', false), 'E3M7');
  assert.equal(nextMapName('E2M9', false), 'E2M6');
  assert.equal(nextMapName('E1M9', false), 'E1M4');
});

test('Ultimate DOOM E1M1 courtyard switch PWAD (special 103 S1 Door Open Stay) flips SW1STRTN->SW2STRTN and opens courtyard wall', () => {
  // Inspect doom1.wad E1M1 to pick a real non-special pillar linedef and a closed door sector,
  // then build a clean synthetic PWAD that adds Ultimate DOOM E1M1's courtyard switch special (103).
  const baseE1M1 = G_LoadLevel(doom1Wad, 'E1M1', 2);
  const closedDoorSectorIdx = baseE1M1.sim.sectors.findIndex(
    (s) => s.ceilingHeight === s.floorHeight && s.lineIndices.some((li) => {
      const l = baseE1M1.sim.lines[li];
      const other = l.frontSector === s ? l.backSector : l.frontSector;
      return other && other.ceilingHeight >= s.floorHeight + 64 * FRACUNIT;
    }),
  );
  assert.ok(closedDoorSectorIdx >= 0, 'E1M1 must have a closed door sector');

  const switchLineIdx = baseE1M1.sim.lines.findIndex(
    (l) => l.special === 0 && l.sideNum[0] >= 0 && l.sideNum[1] < 0,
  );
  assert.ok(switchLineIdx >= 0, 'E1M1 must have a one-sided wall linedef');
  const switchSideIdx = baseE1M1.sim.lines[switchLineIdx].sideNum[0];

  const COURTYARD_TAG = 77;
  const pwadBuf = buildWadBuffer('PWAD', cloneMapLumps(doom1Wad, 'E1M1', 'E1M1', (sub) => {
    // Patch LINEDEFS entry (14 bytes each): offset 6 = special (u16), offset 8 = tag (u16)
    const ld = sub.get('LINEDEFS')!;
    const ldView = new DataView(ld.buffer, ld.byteOffset, ld.byteLength);
    ldView.setUint16(switchLineIdx * 14 + 6, 103, true); // S1 Door Open Stay (Ultimate DOOM E1M1 switch!)
    ldView.setUint16(switchLineIdx * 14 + 8, COURTYARD_TAG, true);

    // Patch SIDEDEFS entry (30 bytes each): offset 20 = midTexture (8 ASCII bytes)
    const sd = sub.get('SIDEDEFS')!;
    writeAscii8(sd, switchSideIdx * 30 + 20, 'SW1STRTN');

    // Patch SECTORS entry (26 bytes each): offset 24 = tag (u16)
    const sec = sub.get('SECTORS')!;
    const secView = new DataView(sec.buffer, sec.byteOffset, sec.byteLength);
    secView.setUint16(closedDoorSectorIdx * 26 + 24, COURTYARD_TAG, true);
  }));

  const patchedWad = Wad.compose(doom1Buf, [pwadBuf]);
  const level = G_LoadLevel(patchedWad, 'E1M1', 2);
  const { sim, map, player } = level;

  const line = sim.lines[switchLineIdx];
  const side = map.sideDefs[switchSideIdx];
  const doorSec = sim.sectors[closedDoorSectorIdx];
  assert.equal(line.special, 103);
  assert.equal(line.tag, COURTYARD_TAG);
  assert.equal(side.midTexture, 'SW1STRTN');
  assert.equal(doorSec.tag, COURTYARD_TAG);
  assert.equal(doorSec.ceilingHeight, doorSec.floorHeight, 'courtyard wall starts closed');

  P_ConsumeGeoDirty();
  assert.equal(P_UseSpecialLine(player.mo!, line, 0), true);
  assert.equal(line.special, 0, 'S1 switch special must clear after activation');
  assert.equal(side.midTexture, 'SW2STRTN', 'switch texture must flip SW1STRTN -> SW2STRTN');
  assert.equal(P_ConsumeGeoDirty(), true, 'switch flip must flag geometry dirty');

  // Tick enough for the door to open fully (128+ units at 2 units/tic = 64+ tics)
  for (let t = 0; t < 120; t++) P_Ticker([player]);
  assert.ok(
    doorSec.ceilingHeight >= doorSec.floorHeight + 60 * FRACUNIT,
    `courtyard door should stay wide open, got height ${(doorSec.ceilingHeight - doorSec.floorHeight) / FRACUNIT}`,
  );
  // Wait past normal door close wait (150 tics): special 103 is Open Stay so it must stay open!
  const openHeight = doorSec.ceilingHeight;
  for (let t = 0; t < 200; t++) P_Ticker([player]);
  assert.equal(doorSec.ceilingHeight, openHeight, 'special 103 door must stay permanently open');
});

test('Ultimate DOOM boss triggers: E4M6 Cyberdemon (tag 666 blazeOpen) and E4M8 Spider Mastermind (tag 666 lowerFloorToLowest)', () => {
  const baseE1M1 = G_LoadLevel(doom1Wad, 'E1M1', 2);
  const closedDoorIdx = baseE1M1.sim.sectors.findIndex(
    (s) => s.ceilingHeight === s.floorHeight && s.lineIndices.some((li) => {
      const l = baseE1M1.sim.lines[li];
      const other = l.frontSector === s ? l.backSector : l.frontSector;
      return other && other.ceilingHeight >= s.floorHeight + 64 * FRACUNIT;
    }),
  );
  const raisedFloorIdx = baseE1M1.sim.sectors.findIndex(
    (s) => s.lineIndices.some((li) => {
      const l = baseE1M1.sim.lines[li];
      const other = l.frontSector === s ? l.backSector : l.frontSector;
      return other && other.floorHeight < s.floorHeight;
    }),
  );
  assert.ok(closedDoorIdx >= 0 && raisedFloorIdx >= 0);

  const retailPwad = buildWadBuffer('PWAD', [
    ...cloneMapLumps(doom1Wad, 'E1M1', 'E4M6', (sub) => {
      const sec = sub.get('SECTORS')!;
      new DataView(sec.buffer, sec.byteOffset, sec.byteLength).setUint16(closedDoorIdx * 26 + 24, 666, true);
    }),
    ...cloneMapLumps(doom1Wad, 'E1M1', 'E4M8', (sub) => {
      const sec = sub.get('SECTORS')!;
      new DataView(sec.buffer, sec.byteOffset, sec.byteLength).setUint16(raisedFloorIdx * 26 + 24, 666, true);
    }),
  ]);
  const retailWad = Wad.compose(doom1Buf, [retailPwad]);

  // E4M6: Cyberdemon death opens tag 666 door at blazing speed
  {
    const level = G_LoadLevel(retailWad, 'E4M6', 2);
    const doorSec = level.sim.sectors[closedDoorIdx];
    const startCeil = doorSec.ceilingHeight;
    const cyber = P_SpawnMobj(level.player.mo!.x + 64 * FRACUNIT, level.player.mo!.y, level.player.mo!.z, MT.MT_CYBORG);
    cyber.health = 0;
    A_BossDeath(cyber);
    for (let t = 0; t < 30; t++) P_Ticker([level.player]);
    assert.ok(doorSec.ceilingHeight > startCeil + 48 * FRACUNIT, 'E4M6 Cyberdemon death should blazeOpen tag 666 door');
  }

  // E4M8: Spider Mastermind death lowers tag 666 floor to lowest neighbor
  {
    const level = G_LoadLevel(retailWad, 'E4M8', 2);
    const floorSec = level.sim.sectors[raisedFloorIdx];
    const startFloor = floorSec.floorHeight;
    const spider = P_SpawnMobj(level.player.mo!.x + 64 * FRACUNIT, level.player.mo!.y, level.player.mo!.z, MT.MT_SPIDER);
    spider.health = 0;
    A_BossDeath(spider);
    for (let t = 0; t < 120; t++) P_Ticker([level.player]);
    assert.ok(floorSec.floorHeight < startFloor, 'E4M8 Spider Mastermind death should lower tag 666 floor');
  }
});

// ---- 3. Episode 4 Menu, Retail Read This!, Intermissions, Finales, Music, DEMO4 ----

test('Menu exposes all 4 episodes on retail WAD (with M_EPI4 or STCFN fallback) and retail HELP -> CREDIT Read This!', () => {
  const patches = new Map<string, IndexedImage>();
  for (const name of [...menuLumps(), ...fontLumps(), 'TITLEPIC', 'CREDIT', 'HELP1', 'HELP2']) {
    if (doom1Wad.checkNumForName(name) >= 0) patches.set(name, decodePatch(doom1Wad.lump(name)));
  }
  patches.set('M_EPI4', makeDummyPatch(140, 16));
  patches.set('HELP', makeDummyPatch(320, 200));
  patches.delete('HELP1'); // Ultimate DOOM ships HELP + CREDIT, not HELP1/HELP2!

  const started: Array<{ skill: number; ep: number }> = [];
  const baseHooks: MenuHooks = {
    inGame: () => false,
    newGame: (skill, ep) => { started.push({ skill, ep }); },
    hasEpisode: (ep) => ep >= 1 && ep <= 4,
    hasLump: (name) => patches.has(name),
    setMouseSens: () => {},
    setSfxVol: () => {},
    setMusicVol: () => {},
    setScreenSize: () => {},
    setDetail: () => {},
    endGame: () => {},
    quitGame: () => {},
  };

  setSoundBackend({ startSound: () => {}, changeMusic: () => {}, stopMusic: () => {} });

  // 1) Retail WAD with M_EPI4: navigate to New Game -> Down x3 -> Enter -> Enter (default skill)
  const m = new Menu(baseHooks);
  m.open();
  m.key('Enter'); // New Game -> Episode Select
  let quads = m.build(patches);
  assert.ok(quads.some((q) => q.name === 'M_EPI4'), 'Episode Select must draw M_EPI4 when present');
  m.key('ArrowDown');
  m.key('ArrowDown');
  m.key('ArrowDown');
  m.key('Enter'); // Episode 4 -> Skill Select
  m.key('Enter'); // Confirm skill
  assert.deepEqual(started, [{ skill: 2, ep: 4 }], 'selecting Episode 4 must start ep=4');

  // 2) Retail WAD WITHOUT M_EPI4 patch: Episode 4 still appears via STCFN fallback text
  const patchesNoEpi4 = new Map(patches);
  patchesNoEpi4.delete('M_EPI4');
  const mNoEpi4 = new Menu({ ...baseHooks, hasLump: (n) => patchesNoEpi4.has(n) });
  mNoEpi4.open();
  mNoEpi4.key('Enter'); // New Game -> Episode Select
  quads = mNoEpi4.build(patchesNoEpi4);
  assert.ok(quads.some((q) => q.name === 'STCFN084'), 'missing M_EPI4 should fall back to STCFN text');

  // 3) Retail Read This!: HELP -> CREDIT (when HELP1 absent)
  m.open();
  m.key('ArrowDown'); // Options
  m.key('ArrowDown'); // Load
  m.key('ArrowDown'); // Save
  m.key('ArrowDown'); // Read This!
  m.key('Enter');
  quads = m.build(patches);
  assert.ok(quads.some((q) => q.name === 'HELP'), 'retail Read This! page 1 must render HELP');
  m.key('Enter');
  quads = m.build(patches);
  assert.ok(quads.some((q) => q.name === 'CREDIT'), 'retail Read This! page 2 must advance to CREDIT');

  // 4) Shareware guard still blocks Episodes 2 & 3 with SHAREWARE_NOTICE
  const swStarted: Array<{ skill: number; ep: number }> = [];
  const swMenu = new Menu({
    ...baseHooks,
    newGame: (skill, ep) => { swStarted.push({ skill, ep }); },
    hasEpisode: (ep) => ep === 1,
  });
  swMenu.open();
  swMenu.key('Enter'); // Episode Select
  swMenu.key('ArrowDown'); // Episode 2
  swMenu.key('Enter'); // Triggers SHAREWARE_NOTICE modal instead of skill select
  assert.equal(swMenu.modalMessage, SHAREWARE_NOTICE);
  assert.equal(swStarted.length, 0);
});

test('Intermission supports Episodes 1–4 backdrops, animations, level titles, and E4 INTERPIC without par/splats', () => {
  const lumps = wiLumps();
  for (const req of ['WIMAP0', 'WIMAP1', 'WIMAP2', 'INTERPIC', 'WILV10', 'WILV20', 'WILV30', 'WILV38', 'WIA10700', 'WIA20000']) {
    assert.ok(lumps.includes(req), `wiLumps() must include ${req}`);
  }

  const patches = new Map<string, IndexedImage>();
  for (const name of lumps) patches.set(name, makeDummyPatch(name.startsWith('WIMAP') || name === 'INTERPIC' ? 320 : 64, name.startsWith('WIMAP') || name === 'INTERPIC' ? 200 : 16));

  // Episode 2: WIMAP1 + WILV10 + WIA1* animations + splats in ShowNextLoc
  const wi2 = createIntermission();
  wi2.start({ episode: 2, last: 0, next: 1, kills: 100, items: 100, secret: 100, time: 45, par: 90 });
  const q2Stat = wi2.draw(patches);
  assert.ok(q2Stat.some((q) => q.name === 'WIMAP1'), 'Episode 2 must draw WIMAP1');
  assert.ok(q2Stat.some((q) => q.name === 'WILV10'), 'Episode 2 must draw WILV10');
  assert.ok(q2Stat.some((q) => q.name === 'WIPAR'), 'Episode 2 must show par time');
  wi2.advance();
  wi2.tick(); // snap stats
  wi2.advance();
  wi2.tick(); // enter ShowNextLoc
  const q2Next = wi2.draw(patches);
  assert.ok(q2Next.some((q) => q.name === 'WISPLAT'), 'Episode 2 ShowNextLoc draws splats');
  assert.ok(q2Next.some((q) => q.name === 'WIURH0' || q.name === 'WIURH1'), 'Episode 2 ShowNextLoc draws You Are Here');

  // Episode 4: INTERPIC + WILV30 + NO WIPAR when par=0 + NO splats / NO pointer in ShowNextLoc
  const wi4 = createIntermission();
  wi4.start({ episode: 4, last: 0, next: 1, kills: 60, items: 75, secret: 50, time: 60, par: 0 });
  for (let i = 0; i < 400; i++) wi4.tick();
  const q4Stat = wi4.draw(patches);
  assert.ok(q4Stat.some((q) => q.name === 'INTERPIC'), 'Episode 4 must draw INTERPIC');
  assert.ok(q4Stat.some((q) => q.name === 'WILV30'), 'Episode 4 must draw WILV30');
  assert.equal(q4Stat.some((q) => q.name === 'WIPAR'), false, 'Episode 4 must omit WIPAR when par === 0');
  wi4.advance();
  wi4.tick(); // enter ShowNextLoc
  const q4Next = wi4.draw(patches);
  assert.equal(q4Next.some((q) => q.name === 'WISPLAT'), false, 'Episode 4 must not draw map splats');
  assert.equal(q4Next.some((q) => q.name === 'WIURH0' || q.name === 'WIURH1'), false, 'Episode 4 must not draw You Are Here');
  assert.ok(q4Next.some((q) => q.name === 'WILV31'), 'Episode 4 ShowNextLoc draws Entering WILV31');
});

test('Episode 3 bunny finale (PFUB1 -> PFUB2 + END0..END6 + D_BUNNY) and Episode 4 ENDPIC finale', () => {
  const fl = finaleLumps();
  for (const n of ['PFUB1', 'PFUB2', 'END0', 'END6', 'ENDPIC', 'VICTORY2']) {
    assert.ok(fl.includes(n), `finaleLumps() must include ${n}`);
  }
  assert.deepEqual(finaleFlats(), ['FLOOR4_8', 'SFLR6_1', 'MFLR8_4', 'MFLR8_3']);

  const playedSfx: string[] = [];
  setSoundBackend({
    startSound: (_o, s) => { playedSfx.push(s); },
    changeMusic: () => {},
    stopMusic: () => {},
  });

  const patches = new Map<string, IndexedImage>();
  for (const n of [...fl, ...finaleFlats(), ...fontLumps()]) {
    patches.set(n, makeDummyPatch(n === 'PFUB1' || n === 'PFUB2' || n === 'ENDPIC' ? 320 : 64, n === 'PFUB1' || n === 'PFUB2' || n === 'ENDPIC' ? 200 : 64));
  }

  // Episode 3 bunny finale
  const f3 = createFinale();
  f3.start({ episode: 3, shareware: false });
  assert.equal(f3.flat, 'MFLR8_4');
  assert.equal(f3.text, E3TEXT);
  assert.equal(f3.consumeMusicChange(), null);
  f3.advance(); // reveal full text
  f3.advance(); // enter stage 1 (bunny scroll)
  assert.equal(f3.stage, 1);
  assert.equal(f3.consumeWipe(), true);
  assert.equal(f3.consumeMusicChange(), 'D_BUNNY', 'E3 stage 1 must trigger D_BUNNY music once');
  assert.equal(f3.consumeMusicChange(), null);

  let quads = f3.draw(patches);
  assert.ok(quads.some((q) => q.name === 'PFUB1'), 'E3 bunny starts on PFUB1');
  // Advance past hold tics (230) -> transitions to PFUB2 with wipe
  for (let i = 0; i < 235; i++) f3.tick();
  assert.equal(f3.consumeWipe(), true, 'PFUB1 -> PFUB2 transition triggers melt wipe');
  quads = f3.draw(patches);
  assert.ok(quads.some((q) => q.name === 'PFUB2'), 'E3 bunny reveals PFUB2');

  // Advance past END0..END6 sequence -> stamps END6 with sfx_pistol shots
  for (let i = 0; i < 200; i++) f3.tick();
  quads = f3.draw(patches);
  assert.ok(quads.some((q) => q.name === 'END6'), 'E3 bunny finishes on END6 ("THE END")');
  assert.ok(playedSfx.includes('sfx_pistol'), 'E3 THE END letters fire sfx_pistol');

  // Episode 4 finale
  const f4 = createFinale();
  f4.start({ episode: 4, shareware: false });
  assert.equal(f4.flat, 'MFLR8_3');
  assert.equal(f4.text, E4TEXT);
  f4.advance();
  f4.advance();
  assert.equal(f4.stage, 1);
  quads = f4.draw(patches);
  assert.ok(quads.some((q) => q.name === 'ENDPIC'), 'E4 stage 1 draws ENDPIC');
});

test('Episode 4 levelMusicFor falls back to vanilla spmus table when D_E4M* is absent, and attractStep supports DEMO4', () => {
  // Backwards-compatible default without hasLump
  assert.equal(levelMusicFor('E4M1'), 'D_E4M1');

  // Ultimate DOOM DOOM.WAD has no D_E4M* lumps -> maps to vanilla spmus table
  const noE4 = (name: string) => !name.startsWith('D_E4M');
  for (let m = 1; m <= 9; m++) {
    assert.equal(levelMusicFor(`E4M${m}`, noE4), E4_FALLBACK_MUSIC[m - 1]);
  }
  // Freedoom ships D_E4M1..D_E4M9 -> uses custom E4 track when present
  assert.equal(levelMusicFor('E4M1', () => true), 'D_E4M1');

  // Attract cycle: 6 steps without DEMO4, 7 steps with DEMO4
  const seq6 = Array.from({ length: 6 }, (_, i) => attractStep(i, false, false));
  assert.deepEqual(seq6.map((s) => s.kind === 'demo' ? `DEMO${s.num}` : s.name), [
    'TITLEPIC', 'DEMO1', 'CREDIT', 'DEMO2', 'CREDIT', 'DEMO3',
  ]);
  assert.deepEqual(attractStep(6, false, false), { kind: 'page', name: 'TITLEPIC', tics: 170 });

  const seq7 = Array.from({ length: 7 }, (_, i) => attractStep(i, false, true));
  assert.deepEqual(seq7.map((s) => s.kind === 'demo' ? `DEMO${s.num}` : s.name), [
    'TITLEPIC', 'DEMO1', 'CREDIT', 'DEMO2', 'CREDIT', 'DEMO3', 'DEMO4',
  ]);
  assert.deepEqual(attractStep(7, false, true), { kind: 'page', name: 'TITLEPIC', tics: 170 });
});

// ---- 4. IndexedDB WadStore Persistence, Sanitization & UI + Render Pack Fallback ----

test('sanitizeWadFileName strips paths and control chars, formatWadSize formats human-readable sizes', () => {
  assert.equal(sanitizeWadFileName('C:\\Games\\Steam\\DOOM.WAD'), 'DOOM.WAD');
  assert.equal(sanitizeWadFileName('../../etc/passwd/doom.wad'), 'doom.wad');
  assert.equal(sanitizeWadFileName('  my\x00bad\nfile\r.wad  '), 'mybadfile.wad');
  assert.equal(sanitizeWadFileName('   '), 'custom.wad');
  assert.equal(formatWadSize(512), '512 B');
  assert.equal(formatWadSize(4096), '4 KB');
  assert.equal(formatWadSize(12.4 * 1024 * 1024), '12.4 MB');
});

test('WadStore lifecycle persists custom retail IWAD & PWAD, handles ?wad=shareware, recovers from corruption, and resets cleanly', async () => {
  const store = createMemoryWadStore();
  let fetchCalls = 0;
  const mockFetch = (async () => {
    fetchCalls++;
    return new Response(doom1Buf.slice(0), { status: 200 });
  }) as unknown as typeof fetch;

  // 1) Initial load with empty store uses bundled doom1.wad
  const init1 = await loadInitialWad({ store, fetchImpl: mockFetch, search: '' });
  assert.equal(fetchCalls, 1);
  assert.equal(init1.info.source, 'bundled');
  assert.equal(init1.info.gameMode, 'shareware');
  assert.equal(init1.warning, undefined);

  // 2) Store a synthetic retail Ultimate DOOM IWAD
  const retailBuf = buildPlayableRetailIwad();
  const resRetail = await storeUserWadBuffer(retailBuf, 'C:\\Steam\\DOOM.WAD', { store, fetchImpl: mockFetch });
  assert.equal(resRetail.ok, true);
  assert.equal(resRetail.info.source, 'custom');
  assert.equal(resRetail.info.fileName, 'DOOM.WAD');
  assert.equal(resRetail.info.gameMode, 'retail');
  assert.deepEqual(resRetail.info.episodes, [1, 2, 3, 4]);

  // 3) Reload boots straight from stored retail IWAD (zero network fetch!)
  const init2 = await loadInitialWad({ store, fetchImpl: mockFetch, search: '' });
  assert.equal(fetchCalls, 1, 'stored IWAD must not re-fetch doom1.wad');
  assert.equal(init2.info.source, 'custom');
  assert.equal(init2.info.gameMode, 'retail');
  assert.equal(init2.info.fileName, 'DOOM.WAD');

  // 4) Overlay a PWAD on top of stored retail IWAD
  const pwadBuf = buildWadBuffer('PWAD', [{ name: 'CUSTOM1', data: new Uint8Array([7, 8, 9]) }]);
  const resPwad = await storeUserWadBuffer(pwadBuf, 'courtyard.wad', { store, fetchImpl: mockFetch });
  assert.equal(resPwad.ok, true);
  assert.equal(resPwad.magic, 'PWAD');
  assert.deepEqual(resPwad.info.pwadNames, ['courtyard.wad']);

  const init3 = await loadInitialWad({ store, fetchImpl: mockFetch, search: '' });
  assert.deepEqual(init3.info.pwadNames, ['courtyard.wad']);
  assert.deepEqual([...init3.wad.lump('CUSTOM1')], [7, 8, 9]);

  // 5) ?wad=shareware bypasses stored WAD temporarily without deleting it
  const initBypass = await loadInitialWad({ store, fetchImpl: mockFetch, search: '?wad=shareware' });
  assert.equal(initBypass.info.source, 'bundled');
  assert.equal(initBypass.info.gameMode, 'shareware');
  assert.ok(await store.getIwad(), '?wad=shareware must not erase stored WAD');

  // 6) Invalid upload (corrupt buffer) is rejected without clobbering stored IWAD
  const badRes = await storeUserWadBuffer(new ArrayBuffer(8), 'broken.wad', { store, fetchImpl: mockFetch });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /too small/i);
  assert.equal((await store.getIwad())?.fileName, 'DOOM.WAD');

  // 7) clearStoredPwads keeps retail IWAD while removing PWADs
  await clearStoredPwads(store);
  const initNoPwad = await loadInitialWad({ store, fetchImpl: mockFetch, search: '' });
  assert.equal(initNoPwad.info.gameMode, 'retail');
  assert.deepEqual(initNoPwad.info.pwadNames, []);

  // 8) Corrupt stored IWAD auto-recovers back to bundled doom1.wad with a warning
  await store.saveIwad({ version: 1, fileName: 'corrupt.wad', data: new ArrayBuffer(16), byteLength: 16, savedAt: 1 });
  const initRecovered = await loadInitialWad({ store, fetchImpl: mockFetch, search: '' });
  assert.equal(initRecovered.info.source, 'bundled');
  assert.ok(initRecovered.warning && /reset to bundled/i.test(initRecovered.warning));
  assert.equal(await store.getIwad(), null, 'corrupt stored record should be cleared');

  // 9) resetToSharewareWad clears both IWAD and PWADs
  await storeUserWadBuffer(retailBuf, 'DOOM.WAD', { store, fetchImpl: mockFetch });
  await storeUserWadBuffer(pwadBuf, 'mod.wad', { store, fetchImpl: mockFetch });
  await resetToSharewareWad(store);
  assert.equal(await store.getIwad(), null);
  assert.deepEqual(await store.getPwads(), []);
});

test('wireWadUI places #wad-btn before #controls-btn, updates status/reset without innerHTML, and handles popover toggle', async () => {
  type Listener = (ev: Record<string, unknown>) => void;
  class MockEl {
    id = '';
    className = '';
    type = '';
    accept = '';
    hidden = false;
    disabled = false;
    textContent = '';
    title = '';
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    children: MockEl[] = [];
    parentNode: MockEl | null = null;
    attributes = new Map<string, string>();
    listeners = new Map<string, Listener[]>();
    classList = {
      add: (...cls: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        this.className = [...set].join(' ');
      },
      remove: (...cls: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.delete(c);
        this.className = [...set].join(' ');
      },
      toggle: (c: string, force?: boolean) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        const on = force === undefined ? !set.has(c) : force;
        if (on) set.add(c); else set.delete(c);
        this.className = [...set].join(' ');
        return on;
      },
      contains: (c: string) => this.className.split(/\s+/).includes(c),
    };
    constructor(public readonly tagName: string) {}
    appendChild(child: MockEl): MockEl {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child: MockEl, ref: MockEl | null): MockEl {
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child: MockEl): MockEl {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    replaceChildren(...nodes: MockEl[]): void {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k: string, v: string): void { this.attributes.set(k, v); }
    getAttribute(k: string): string | null { return this.attributes.get(k) ?? null; }
    addEventListener(type: string, fn: Listener): void {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: Listener): void {
      const list = this.listeners.get(type);
      if (list) this.listeners.set(type, list.filter((x) => x !== fn));
    }
    dispatch(type: string, ev: Record<string, unknown> = {}): void {
      const full = { stopPropagation() {}, preventDefault() {}, target: this, ...ev };
      for (const fn of this.listeners.get(type) ?? []) fn(full);
    }
    contains(other: MockEl | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    focus(): void {}
    click(): void { this.dispatch('click'); }
    querySelector(sel: string): MockEl | null {
      if (sel.startsWith('#')) {
        const targetId = sel.slice(1);
        const walk = (n: MockEl): MockEl | null => {
          if (n.id === targetId) return n;
          for (const c of n.children) {
            const hit = walk(c);
            if (hit) return hit;
          }
          return null;
        };
        return walk(this);
      }
      return null;
    }
  }

  const root = new MockEl('body');
  const toolbar = new MockEl('div');
  toolbar.id = 'toolbar';
  const controlsBtn = new MockEl('button');
  controlsBtn.id = 'controls-btn';
  toolbar.appendChild(controlsBtn);
  root.appendChild(toolbar);
  const canvas = new MockEl('canvas');
  root.appendChild(canvas);

  const docListeners = new Map<string, Listener[]>();
  const mockDoc = {
    body: root,
    pointerLockElement: null,
    exitPointerLock: () => {},
    createElement: (tag: string) => new MockEl(tag),
    createTextNode: (t: string) => { const n = new MockEl('#text'); n.textContent = t; return n; },
    querySelector: (sel: string) => root.querySelector(sel),
    addEventListener: (t: string, fn: Listener) => {
      docListeners.set(t, [...(docListeners.get(t) ?? []), fn]);
    },
    removeEventListener: (t: string, fn: Listener) => {
      docListeners.set(t, (docListeners.get(t) ?? []).filter((x) => x !== fn));
    },
  };
  const winListeners = new Map<string, Listener[]>();
  const mockWin = {
    addEventListener: (t: string, fn: Listener) => {
      winListeners.set(t, [...(winListeners.get(t) ?? []), fn]);
    },
    removeEventListener: (t: string, fn: Listener) => {
      winListeners.set(t, (winListeners.get(t) ?? []).filter((x) => x !== fn));
    },
  };

  let currentInfo: WadInfo = {
    source: 'bundled',
    fileName: 'doom1.wad',
    byteLength: doom1Buf.byteLength,
    gameMode: 'shareware',
    episodes: [1],
    title: 'DOOM Shareware v1.9 (doom1.wad)',
    shortLabel: 'Shareware',
    isFreedoom: false,
    pwadNames: [],
    saveScopeKey: '',
  };
  let resetCalls = 0;

  const controller: WadUIController = {
    getInfo: () => currentInfo,
    loadFile: async () => ({ ok: false, error: 'Test error' }),
    clearPwads: async () => {},
    resetToShareware: async () => { resetCalls++; },
  };

  const handle = wireWadUI(
    canvas as unknown as HTMLCanvasElement,
    controller,
    { document: mockDoc as unknown as Document, window: mockWin as unknown as Window },
  );

  // Placed directly inside #toolbar before #controls-btn
  assert.equal(toolbar.children[0].id, 'wad-btn');
  assert.equal(toolbar.children[1].id, 'controls-btn');
  assert.equal(handle.isOpen(), false);
  assert.equal((root.querySelector('#wad-reset-btn')!).disabled, true, 'reset disabled on default shareware');

  // Toggle open/close and update to Ultimate DOOM
  handle.open();
  assert.equal(handle.isOpen(), true);
  assert.equal((handle.button as unknown as MockEl).getAttribute('aria-expanded'), 'true');

  currentInfo = {
    ...currentInfo,
    source: 'custom',
    fileName: 'DOOM.WAD',
    gameMode: 'retail',
    episodes: [1, 2, 3, 4],
    title: 'The Ultimate DOOM (DOOM.WAD)',
    shortLabel: 'Ultimate DOOM',
    saveScopeKey: 'retail:DOOM.WAD',
  };
  handle.sync();
  assert.equal((root.querySelector('#wad-btn-label')!).textContent, 'WAD: Ultimate DOOM');
  assert.equal((root.querySelector('#wad-edition-badge')!).textContent, 'Ultimate DOOM');
  assert.equal((root.querySelector('#wad-reset-btn')!).disabled, false, 'reset enabled when custom WAD active');

  (root.querySelector('#wad-reset-btn')!).click();
  await Promise.resolve();
  assert.equal(resetCalls, 1);

  // Enter/Space/Tab on the button or panel must not bubble to the game's
  // window keydown handler, but must keep their native default.
  for (const el of [handle.button as unknown as MockEl, handle.panel as unknown as MockEl]) {
    for (const code of ['Enter', 'Space', 'Tab']) {
      let stopped = 0;
      let prevented = 0;
      el.dispatch('keydown', { code, stopPropagation() { stopped++; }, preventDefault() { prevented++; } });
      assert.equal(stopped, 1, `${code} propagation stopped on ${el.id}`);
      assert.equal(prevented, 0, `${code} default kept on ${el.id}`);
    }
  }

  handle.destroy();
  assert.equal(root.querySelector('#wad-panel'), null);
});

test('Render Pack loaders degrade cleanly for non-shareware Episode 2–4 textures (matchedCount=0, page=-1 fallback)', async () => {
  const sharewareUpscaledManifest = {
    version: 1,
    scale: 4,
    format: 'webp',
    basePath: './texture/upscaled',
    categories: {
      walls: {
        STARTAN2: { file: 'walls/STARTAN2.webp', origWidth: 128, origHeight: 128, width: 512, height: 512, scale: 4, masked: false, tiling: true },
      },
      flats: {},
      sprites: {},
      hud: {},
    },
  };
  const sharewarePbrManifest = {
    version: 1,
    source: 'original',
    format: 'webp',
    basePath: './texture/pbr/original',
    categories: {
      walls: {
        STARTAN2: {
          normal: 'walls/STARTAN2.nrm.webp',
          orm: 'walls/STARTAN2.orm.webp',
          origWidth: 128,
          origHeight: 128,
          width: 128,
          height: 128,
          scale: 1,
          masked: false,
          tiling: true,
        },
      },
      flats: {},
      sprites: {},
      hud: {},
    },
  };

  const okManifestFetch = (manifestObj: unknown) => (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('manifest.json')) {
      return new Response(JSON.stringify(manifestObj), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  // Non-shareware Episode 4 textures absent from shareware-only manifest:
  // matchedCount === 0, loadedCount === 0, every layer has page === -1 fallback!
  const hdLoader = new UpscaledPackLoader('./texture/upscaled/manifest.json', okManifestFetch(sharewareUpscaledManifest), new AssetFetchGate(4, 1));
  const hdPacked = await loadAndPackUpscaledLayered(
    3,
    [
      { layer: 0, category: 'walls', name: 'SKY4' },
      { layer: 1, category: 'walls', name: 'WOODMET1' },
      { layer: 2, category: 'flats', name: 'MFLR8_3' },
    ],
    hdLoader,
    null,
  );
  assert.ok(hdPacked, 'upscaled pack loader must not return null when manifest loads');
  assert.equal(hdPacked.matchedCount, 0);
  assert.equal(hdPacked.loadedCount, 0);
  for (let i = 0; i < 3; i++) {
    assert.equal(hdPacked.layout.infoData[i * HD_ENTRY_FLOATS + 4], -1, `layer ${i} falls back to WAD texture`);
  }

  const pbrLoader = new PbrPackLoader('./texture/pbr/original/manifest.json', okManifestFetch(sharewarePbrManifest), new AssetFetchGate(4, 1));
  const pbrPacked = await loadAndPackPbrLayered(
    3,
    [
      { layer: 0, category: 'walls', name: 'SKY4' },
      { layer: 1, category: 'walls', name: 'ASHWALL3' },
      { layer: 2, category: 'flats', name: 'MFLR8_3' },
    ],
    pbrLoader,
    null,
  );
  assert.ok(pbrPacked, 'PBR pack loader must not return null when manifest loads');
  assert.equal(pbrPacked.matchedCount, 0);
  assert.equal(pbrPacked.loadedCount, 0);
  for (let i = 0; i < 3; i++) {
    assert.equal(pbrPacked.layout.infoData[i * HD_ENTRY_FLOATS + 4], -1, `PBR layer ${i} uses neutral fallback`);
  }

  // Contrast: if a texture IS in the manifest but image fetch fails (404), matchedCount > 0 and loadedCount === 0
  const pbrBroken = await loadAndPackPbrLayered(
    1,
    [{ layer: 0, category: 'walls', name: 'STARTAN2' }],
    pbrLoader,
    null,
  );
  assert.ok(pbrBroken);
  assert.equal(pbrBroken.matchedCount, 1);
  assert.equal(pbrBroken.loadedCount, 0);
});
