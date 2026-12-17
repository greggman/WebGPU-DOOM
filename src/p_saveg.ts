// Game state serialization, validation, and browser storage persistence.
// Ported in spirit from linuxdoom-1.10/p_saveg.c and g_game.c's G_DoSaveGame /
// G_DoLoadGame, using a versioned JSON format persisted in localStorage.
//
// Every live thinker (mobjs, doors, lifts, moving floors, crushers, light
// specials) is archived in thinker-list order alongside sector/line/sidedef
// state, switch timers, player inventory/psprites, levelTime, and RNG indices.
// Loading validates the payload before touching live playsim globals so a
// corrupt or incompatible slot never clobbers an active session.

import type { Wad } from './wad.js';
import { FRACBITS } from './m_fixed.js';
import { mobjInfo, states } from './info.js';
import { G_SetupEmptyLevel, type Level } from './g_level.js';
import { allThinkers } from './p_tick.js';
import { P_LevelTime, P_SetLevelTime } from './p_ticker.js';
import { M_SetRandom, randomIndices } from './m_random.js';
import { P_SetThingPosition } from './p_blockmap.js';
import { P_RestoreMobjThinker } from './p_mobj.js';
import { P_RestoreDoor, type DoorType, type VLDoor } from './p_doors.js';
import { P_RestorePlat, type Plat, type PlatStatus, type PlatType } from './p_plats.js';
import { P_RestoreFloor, type FloorMove, type FloorType } from './p_floor.js';
import { P_RestoreCeiling, type Ceiling, type CeilingType } from './p_ceilng.js';
import {
  P_RestoreFireFlicker, P_RestoreGlow, P_RestoreLightFlash, P_RestoreStrobe,
  type FireFlicker, type Glow, type LightFlash, type Strobe,
} from './p_lights.js';
import { P_GetButtons, type SavedButton, type SwitchSlotKey } from './p_switch.js';
import type { PMobj, PPlayer } from './p_local.js';

export const SAVE_SLOTS = 6;
export const SAVE_DESC_MAX = 23; // SAVESTRINGSIZE - 1 in vanilla DOOM
export const SAVE_MAGIC = 'WEBGPU_DOOM_SAVE';
export const SAVE_VERSION = 1;

const KEY_PREFIX = 'webgpu-doom:save:';
const slotDataKey = (slot: number): string => `${KEY_PREFIX}slot:${slot}`;
const slotMetaKey = (slot: number): string => `${KEY_PREFIX}meta:${slot}`;

export interface SaveStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Browser localStorage wrapper that safely degrades if storage is blocked. */
export function defaultSaveStorage(): SaveStorage {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage;
    }
  } catch {
    // Storage access denied (e.g., restricted sandboxed iframe).
  }
  return createMemoryStorage();
}

/** In-memory storage backend for headless tests or restricted contexts. */
export function createMemoryStorage(): SaveStorage {
  const store = new Map<string, string>();
  return {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
    removeItem: (k) => { store.delete(k); },
  };
}

export interface SaveSlotMeta {
  slot: number;
  description: string;
  mapName: string;
  skill: number;
  savedAt: number;
}

export interface SavedSector {
  floorHeight: number;
  ceilingHeight: number;
  floorPic: string;
  ceilingPic: string;
  lightLevel: number;
  special: number;
  tag: number;
  soundTargetId: number;
  soundTraversed: number;
}

export interface SavedLine {
  flags: number;
  special: number;
  tag: number;
  seen: boolean;
}

export interface SavedSideDef {
  textureOffset: number;
  rowOffset: number;
  topTexture: string;
  bottomTexture: string;
  midTexture: string;
}

export interface SavedMobj {
  kind: 'mobj';
  id: number;
  x: number;
  y: number;
  z: number;
  angle: number;
  momx: number;
  momy: number;
  momz: number;
  radius: number;
  height: number;
  floorZ: number;
  ceilingZ: number;
  type: number;
  state: number;
  tics: number;
  sprite: number;
  frame: number;
  flags: number;
  health: number;
  targetId: number;
  tracerId: number;
  lastLook: number;
  reactionTime: number;
  threshold: number;
  moveDir: number;
  moveCount: number;
  spawnPoint?: { x: number; y: number; angle: number; type: number; options: number };
}

export interface SavedDoor {
  kind: 'door';
  sector: number;
  type: DoorType;
  topHeight: number;
  speed: number;
  direction: number;
  topWait: number;
  topCountdown: number;
}

export interface SavedPlat {
  kind: 'plat';
  sector: number;
  speed: number;
  low: number;
  high: number;
  wait: number;
  count: number;
  status: PlatStatus;
  oldStatus: PlatStatus;
  crush: boolean;
  tag: number;
  type: PlatType;
}

export interface SavedFloor {
  kind: 'floor';
  sector: number;
  type: FloorType;
  crush: boolean;
  direction: number;
  newSpecial: number;
  texture: string;
  floorDestHeight: number;
  speed: number;
}

export interface SavedCeiling {
  kind: 'ceiling';
  sector: number;
  type: CeilingType;
  bottomHeight: number;
  topHeight: number;
  speed: number;
  crush: boolean;
  direction: number;
  tag: number;
  oldDirection: number;
}

export interface SavedLightFlash {
  kind: 'lightFlash';
  sector: number;
  count: number;
  maxLight: number;
  minLight: number;
  maxTime: number;
  minTime: number;
}

export interface SavedStrobe {
  kind: 'strobe';
  sector: number;
  count: number;
  minLight: number;
  maxLight: number;
  darkTime: number;
  brightTime: number;
}

export interface SavedGlow {
  kind: 'glow';
  sector: number;
  minLight: number;
  maxLight: number;
  direction: number;
}

export interface SavedFireFlicker {
  kind: 'fireFlicker';
  sector: number;
  count: number;
  maxLight: number;
  minLight: number;
}

export type SavedThinker =
  | SavedMobj
  | SavedDoor
  | SavedPlat
  | SavedFloor
  | SavedCeiling
  | SavedLightFlash
  | SavedStrobe
  | SavedGlow
  | SavedFireFlicker;

export interface SavedPSprite {
  state: number;
  tics: number;
  sx: number;
  sy: number;
}

export interface SavedPlayer {
  moId: number;
  viewZ: number;
  viewHeight: number;
  deltaViewHeight: number;
  bob: number;
  health: number;
  state: number;
  armorPoints: number;
  armorType: number;
  ammo: number[];
  maxAmmo: number[];
  weaponOwned: boolean[];
  readyWeapon: number;
  pendingWeapon: number;
  cards: boolean[];
  powers: number[];
  attackerId: number;
  damageCount: number;
  bonusCount: number;
  killCount: number;
  itemCount: number;
  secretCount: number;
  attackDown: boolean;
  useDown: boolean;
  backpack: boolean;
  cheatGod: boolean;
  cheatNoClip: boolean;
  psprites: SavedPSprite[];
  extraLight: number;
  refire: number;
}

export interface SaveGameData {
  magic: typeof SAVE_MAGIC;
  version: typeof SAVE_VERSION;
  description: string;
  savedAt: number;
  mapName: string;
  skill: number;
  levelTime: number;
  rndIndex: number;
  prndIndex: number;
  totalKills: number;
  totalItems: number;
  totalSecret: number;
  sectors: SavedSector[];
  lines: SavedLine[];
  sideDefs: SavedSideDef[];
  thinkers: SavedThinker[];
  buttons: SavedButton[];
  player: SavedPlayer;
}

/** Sanitize a save slot name to DOOM HUD-compatible ASCII within SAVE_DESC_MAX. */
export function sanitizeSaveDescription(raw: string): string {
  let out = '';
  for (const ch of raw.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c === 32 || (c >= 33 && c <= 95)) {
      out += ch;
      if (out.length >= SAVE_DESC_MAX) break;
    }
  }
  return out;
}

/**
 * Capture a complete snapshot of the active level and playsim.
 * Pure read: does not draw from P_Random or mutate any playsim state.
 */
export function P_SerializeGame(level: Level, skill: number, description: string): SaveGameData {
  const { map, sim, player } = level;
  const liveThinkers = allThinkers().filter((t) => !t.removed && t.save);

  // Assign stable sequential IDs to every live mobj before encoding references.
  const mobjIdOf = new Map<PMobj, number>();
  let nextMobjId = 0;
  for (const t of liveThinkers) {
    if (t.save!.kind === 'mobj') {
      mobjIdOf.set(t.save!.data as PMobj, nextMobjId++);
    }
  }
  const refId = (mo: PMobj | null): number => (mo ? (mobjIdOf.get(mo) ?? -1) : -1);

  const sectors: SavedSector[] = sim.sectors.map((s) => ({
    floorHeight: s.floorHeight,
    ceilingHeight: s.ceilingHeight,
    floorPic: s.floorPic,
    ceilingPic: s.ceilingPic,
    lightLevel: s.lightLevel,
    special: s.special,
    tag: s.tag,
    soundTargetId: refId(s.soundTarget),
    soundTraversed: s.soundTraversed,
  }));

  const lines: SavedLine[] = sim.lines.map((l) => ({
    flags: l.flags,
    special: l.special,
    tag: l.tag,
    seen: l.seen,
  }));

  const sideDefs: SavedSideDef[] = map.sideDefs.map((sd) => ({
    textureOffset: sd.textureOffset,
    rowOffset: sd.rowOffset,
    topTexture: sd.topTexture,
    bottomTexture: sd.bottomTexture,
    midTexture: sd.midTexture,
  }));

  const thinkers: SavedThinker[] = [];
  for (const t of liveThinkers) {
    const { kind, data } = t.save!;
    switch (kind) {
      case 'mobj': {
        const mo = data as PMobj;
        thinkers.push({
          kind: 'mobj',
          id: mobjIdOf.get(mo)!,
          x: mo.x,
          y: mo.y,
          z: mo.z,
          angle: mo.angle >>> 0,
          momx: mo.momx,
          momy: mo.momy,
          momz: mo.momz,
          radius: mo.radius,
          height: mo.height,
          floorZ: mo.floorZ,
          ceilingZ: mo.ceilingZ,
          type: mo.type,
          state: mo.state,
          tics: mo.tics,
          sprite: mo.sprite,
          frame: mo.frame,
          flags: mo.flags,
          health: mo.health,
          targetId: refId(mo.target),
          tracerId: refId(mo.tracer),
          lastLook: mo.lastLook,
          reactionTime: mo.reactionTime,
          threshold: mo.threshold,
          moveDir: mo.moveDir,
          moveCount: mo.moveCount,
          spawnPoint: mo.spawnPoint ? { ...mo.spawnPoint } : undefined,
        });
        break;
      }
      case 'door': {
        const d = data as VLDoor;
        thinkers.push({
          kind: 'door',
          sector: d.sector.index,
          type: d.type,
          topHeight: d.topHeight,
          speed: d.speed,
          direction: d.direction,
          topWait: d.topWait,
          topCountdown: d.topCountdown,
        });
        break;
      }
      case 'plat': {
        const p = data as Plat;
        thinkers.push({
          kind: 'plat',
          sector: p.sector.index,
          speed: p.speed,
          low: p.low,
          high: p.high,
          wait: p.wait,
          count: p.count,
          status: p.status,
          oldStatus: p.oldStatus,
          crush: p.crush,
          tag: p.tag,
          type: p.type,
        });
        break;
      }
      case 'floor': {
        const f = data as FloorMove;
        thinkers.push({
          kind: 'floor',
          sector: f.sector.index,
          type: f.type,
          crush: f.crush,
          direction: f.direction,
          newSpecial: f.newSpecial,
          texture: f.texture,
          floorDestHeight: f.floorDestHeight,
          speed: f.speed,
        });
        break;
      }
      case 'ceiling': {
        const c = data as Ceiling;
        thinkers.push({
          kind: 'ceiling',
          sector: c.sector.index,
          type: c.type,
          bottomHeight: c.bottomHeight,
          topHeight: c.topHeight,
          speed: c.speed,
          crush: c.crush,
          direction: c.direction,
          tag: c.tag,
          oldDirection: c.oldDirection,
        });
        break;
      }
      case 'lightFlash': {
        const f = data as LightFlash;
        thinkers.push({
          kind: 'lightFlash',
          sector: f.sector.index,
          count: f.count,
          maxLight: f.maxLight,
          minLight: f.minLight,
          maxTime: f.maxTime,
          minTime: f.minTime,
        });
        break;
      }
      case 'strobe': {
        const s = data as Strobe;
        thinkers.push({
          kind: 'strobe',
          sector: s.sector.index,
          count: s.count,
          minLight: s.minLight,
          maxLight: s.maxLight,
          darkTime: s.darkTime,
          brightTime: s.brightTime,
        });
        break;
      }
      case 'glow': {
        const g = data as Glow;
        thinkers.push({
          kind: 'glow',
          sector: g.sector.index,
          minLight: g.minLight,
          maxLight: g.maxLight,
          direction: g.direction,
        });
        break;
      }
      case 'fireFlicker': {
        const f = data as FireFlicker;
        thinkers.push({
          kind: 'fireFlicker',
          sector: f.sector.index,
          count: f.count,
          maxLight: f.maxLight,
          minLight: f.minLight,
        });
        break;
      }
    }
  }

  const { rndIndex, prndIndex } = randomIndices();
  const savedPlayer: SavedPlayer = {
    moId: refId(player.mo),
    viewZ: player.viewZ,
    viewHeight: player.viewHeight,
    deltaViewHeight: player.deltaViewHeight,
    bob: player.bob,
    health: player.health,
    state: player.state,
    armorPoints: player.armorPoints,
    armorType: player.armorType,
    ammo: [...player.ammo],
    maxAmmo: [...player.maxAmmo],
    weaponOwned: [...player.weaponOwned],
    readyWeapon: player.readyWeapon,
    pendingWeapon: player.pendingWeapon,
    cards: [...player.cards],
    powers: [...player.powers],
    attackerId: refId(player.attacker),
    damageCount: player.damageCount,
    bonusCount: player.bonusCount,
    killCount: player.killCount,
    itemCount: player.itemCount,
    secretCount: player.secretCount,
    attackDown: player.attackDown,
    useDown: player.useDown,
    backpack: player.backpack,
    cheatGod: player.cheatGod,
    cheatNoClip: player.cheatNoClip,
    psprites: player.psprites.map((p) => ({ state: p.state, tics: p.tics, sx: p.sx, sy: p.sy })),
    extraLight: player.extraLight,
    refire: player.refire,
  };

  return {
    magic: SAVE_MAGIC,
    version: SAVE_VERSION,
    description: sanitizeSaveDescription(description),
    savedAt: Date.now(),
    mapName: map.name,
    skill,
    levelTime: P_LevelTime(),
    rndIndex,
    prndIndex,
    totalKills: level.totalKills,
    totalItems: level.totalItems,
    totalSecret: level.totalSecret,
    sectors,
    lines,
    sideDefs,
    thinkers,
    buttons: P_GetButtons(),
    player: savedPlayer,
  };
}

// --- strict validation for untrusted browser storage payloads ---------------

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStr = (v: unknown): v is string => typeof v === 'string';
const VALID_SLOTS = new Set<SwitchSlotKey>(['topTexture', 'midTexture', 'bottomTexture']);

/** Validate an untrusted parsed JSON object against the WAD and engine bounds. */
export function P_ValidateSaveData(raw: unknown, wad: Wad): SaveGameData | null {
  if (!isObj(raw)) return null;
  if (raw.magic !== SAVE_MAGIC || raw.version !== SAVE_VERSION) return null;
  if (!isStr(raw.description) || !isStr(raw.mapName)) return null;
  if (!/^E\dM\d$/.test(raw.mapName) || wad.checkNumForName(raw.mapName) < 0) return null;
  if (!isInt(raw.skill) || raw.skill < 0 || raw.skill > 4) return null;
  if (!isInt(raw.levelTime) || raw.levelTime < 0) return null;
  if (!isInt(raw.rndIndex) || !isInt(raw.prndIndex)) return null;
  if (!isInt(raw.totalKills) || !isInt(raw.totalItems) || !isInt(raw.totalSecret)) return null;
  if (!Array.isArray(raw.sectors) || !Array.isArray(raw.lines) || !Array.isArray(raw.sideDefs)) return null;
  if (!Array.isArray(raw.thinkers) || !Array.isArray(raw.buttons)) return null;
  if (!isObj(raw.player)) return null;

  const numSectors = raw.sectors.length;
  const numSides = raw.sideDefs.length;

  for (const s of raw.sectors) {
    if (!isObj(s) || !isInt(s.floorHeight) || !isInt(s.ceilingHeight) ||
        !isStr(s.floorPic) || !isStr(s.ceilingPic) ||
        !isInt(s.lightLevel) || !isInt(s.special) || !isInt(s.tag) ||
        !isInt(s.soundTargetId) || !isInt(s.soundTraversed)) return null;
  }
  for (const l of raw.lines) {
    if (!isObj(l) || !isInt(l.flags) || !isInt(l.special) || !isInt(l.tag) || !isBool(l.seen)) return null;
  }
  for (const sd of raw.sideDefs) {
    if (!isObj(sd) || !isInt(sd.textureOffset) || !isInt(sd.rowOffset) ||
        !isStr(sd.topTexture) || !isStr(sd.bottomTexture) || !isStr(sd.midTexture)) return null;
  }

  const mobjIds = new Set<number>();
  for (const t of raw.thinkers) {
    if (!isObj(t) || !isStr(t.kind)) return null;
    switch (t.kind) {
      case 'mobj':
        if (!isInt(t.id) || t.id < 0 || mobjIds.has(t.id)) return null;
        if (!isInt(t.x) || !isInt(t.y) || !isInt(t.z) || !isInt(t.angle) ||
            !isInt(t.momx) || !isInt(t.momy) || !isInt(t.momz) ||
            !isInt(t.radius) || !isInt(t.height) || !isInt(t.floorZ) || !isInt(t.ceilingZ) ||
            !isInt(t.type) || t.type < 0 || t.type >= mobjInfo.length ||
            !isInt(t.state) || t.state < 0 || t.state >= states.length ||
            !isInt(t.tics) || !isInt(t.sprite) || !isInt(t.frame) ||
            !isInt(t.flags) || !isInt(t.health) ||
            !isInt(t.targetId) || !isInt(t.tracerId) ||
            !isInt(t.lastLook) || !isInt(t.reactionTime) || !isInt(t.threshold) ||
            !isInt(t.moveDir) || !isInt(t.moveCount)) return null;
        mobjIds.add(t.id);
        break;
      case 'door':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.type) || !isInt(t.topHeight) || !isInt(t.speed) ||
            !isInt(t.direction) || !isInt(t.topWait) || !isInt(t.topCountdown)) return null;
        break;
      case 'plat':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.speed) || !isInt(t.low) || !isInt(t.high) ||
            !isInt(t.wait) || !isInt(t.count) || !isInt(t.status) || !isInt(t.oldStatus) ||
            !isBool(t.crush) || !isInt(t.tag) || !isInt(t.type)) return null;
        break;
      case 'floor':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.type) || !isBool(t.crush) || !isInt(t.direction) ||
            !isInt(t.newSpecial) || !isStr(t.texture) ||
            !isInt(t.floorDestHeight) || !isInt(t.speed)) return null;
        break;
      case 'ceiling':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.type) || !isInt(t.bottomHeight) || !isInt(t.topHeight) ||
            !isInt(t.speed) || !isBool(t.crush) || !isInt(t.direction) ||
            !isInt(t.tag) || !isInt(t.oldDirection)) return null;
        break;
      case 'lightFlash':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.count) || !isInt(t.maxLight) || !isInt(t.minLight) ||
            !isInt(t.maxTime) || !isInt(t.minTime)) return null;
        break;
      case 'strobe':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.count) || !isInt(t.minLight) || !isInt(t.maxLight) ||
            !isInt(t.darkTime) || !isInt(t.brightTime)) return null;
        break;
      case 'glow':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.minLight) || !isInt(t.maxLight) || !isInt(t.direction)) return null;
        break;
      case 'fireFlicker':
        if (!isInt(t.sector) || t.sector < 0 || t.sector >= numSectors ||
            !isInt(t.count) || !isInt(t.maxLight) || !isInt(t.minLight)) return null;
        break;
      default:
        return null;
    }
  }

  for (const b of raw.buttons) {
    if (!isObj(b) || !isInt(b.sideIndex) || b.sideIndex < 0 || b.sideIndex >= numSides ||
        !isStr(b.slot) || !VALID_SLOTS.has(b.slot as SwitchSlotKey) ||
        !isStr(b.restore) || !isInt(b.timer) || !isInt(b.x) || !isInt(b.y)) return null;
  }

  const p = raw.player;
  if (!isInt(p.moId) || !mobjIds.has(p.moId)) return null;
  if (!isInt(p.viewZ) || !isInt(p.viewHeight) || !isInt(p.deltaViewHeight) || !isInt(p.bob) ||
      !isInt(p.health) || !isInt(p.state) || !isInt(p.armorPoints) || !isInt(p.armorType) ||
      !isInt(p.readyWeapon) || p.readyWeapon < 0 || p.readyWeapon >= 9 ||
      !isInt(p.pendingWeapon) || p.pendingWeapon < -1 || p.pendingWeapon >= 9 ||
      !isInt(p.attackerId) || !isInt(p.damageCount) || !isInt(p.bonusCount) ||
      !isInt(p.killCount) || !isInt(p.itemCount) || !isInt(p.secretCount) ||
      !isBool(p.attackDown) || !isBool(p.useDown) || !isBool(p.backpack) ||
      !isBool(p.cheatGod) || !isBool(p.cheatNoClip) ||
      !isInt(p.extraLight) || !isInt(p.refire)) return null;
  if (!Array.isArray(p.ammo) || p.ammo.length !== 4 || !p.ammo.every(isInt)) return null;
  if (!Array.isArray(p.maxAmmo) || p.maxAmmo.length !== 4 || !p.maxAmmo.every(isInt)) return null;
  if (!Array.isArray(p.weaponOwned) || p.weaponOwned.length !== 9 || !p.weaponOwned.every(isBool)) return null;
  if (!Array.isArray(p.cards) || p.cards.length !== 6 || !p.cards.every(isBool)) return null;
  if (!Array.isArray(p.powers) || p.powers.length !== 6 || !p.powers.every(isInt)) return null;
  if (!Array.isArray(p.psprites) || p.psprites.length !== 2) return null;
  for (const ps of p.psprites) {
    if (!isObj(ps) || !isInt(ps.state) || ps.state < 0 || ps.state >= states.length ||
        !isInt(ps.tics) || !isInt(ps.sx) || !isInt(ps.sy)) return null;
  }

  return raw as unknown as SaveGameData;
}

export interface DeserializedGame {
  level: Level;
  skill: number;
  buttons: SavedButton[];
}

/**
 * Rebuild a complete Level + live playsim from a validated SaveGameData.
 * Call P_InitSwitchList + P_RestoreButtons(result.buttons) after this when
 * wiring wall textures in the browser.
 */
export function P_DeserializeGame(wad: Wad, data: SaveGameData): DeserializedGame {
  // Pre-check WAD map lump counts before touching any live playsim globals so
  // an incompatible save (wrong WAD version) aborts cleanly without side effects.
  const mapNum = wad.getNumForName(data.mapName);
  const expectedSectors = (wad.lumpNum(mapNum + 8).length / 26) | 0; // ML_SECTORS
  const expectedLines = (wad.lumpNum(mapNum + 2).length / 14) | 0;   // ML_LINEDEFS
  const expectedSides = (wad.lumpNum(mapNum + 3).length / 30) | 0;   // ML_SIDEDEFS
  if (data.sectors.length !== expectedSectors ||
      data.lines.length !== expectedLines ||
      data.sideDefs.length !== expectedSides) {
    throw new Error(`Save geometry mismatch for ${data.mapName}`);
  }

  const bare = G_SetupEmptyLevel(wad, data.mapName, data.skill);
  const { map, sim, subSectorAt, sectorAt, exitRequested } = bare;

  // 1. Sectors (playsim + renderer map mirror).
  for (let i = 0; i < sim.sectors.length; i++) {
    const s = data.sectors[i];
    const sec = sim.sectors[i];
    sec.floorHeight = s.floorHeight | 0;
    sec.ceilingHeight = s.ceilingHeight | 0;
    sec.floorPic = s.floorPic;
    sec.ceilingPic = s.ceilingPic;
    sec.lightLevel = s.lightLevel | 0;
    sec.special = s.special | 0;
    sec.tag = s.tag | 0;
    sec.soundTraversed = s.soundTraversed | 0;
    sec.soundTarget = null;
    sec.specialData = null;

    const ms = map.sectors[i];
    ms.floorHeight = sec.floorHeight >> FRACBITS;
    ms.ceilingHeight = sec.ceilingHeight >> FRACBITS;
    ms.floorPic = sec.floorPic;
    ms.ceilingPic = sec.ceilingPic;
    ms.lightLevel = sec.lightLevel;
    ms.special = sec.special;
    ms.tag = sec.tag;
  }

  // 2. Lines and sidedefs (door/switch specials, automap seen flags, switch textures).
  for (let i = 0; i < sim.lines.length; i++) {
    const l = data.lines[i];
    const line = sim.lines[i];
    line.flags = l.flags | 0;
    line.special = l.special | 0;
    line.tag = l.tag | 0;
    line.seen = l.seen;
  }
  for (let i = 0; i < map.sideDefs.length; i++) {
    const sd = data.sideDefs[i];
    const side = map.sideDefs[i];
    side.textureOffset = sd.textureOffset | 0;
    side.rowOffset = sd.rowOffset | 0;
    side.topTexture = sd.topTexture;
    side.bottomTexture = sd.bottomTexture;
    side.midTexture = sd.midTexture;
  }

  // 3. Thinkers in exact saved execution order.
  const mobjs = new Map<number, PMobj>();
  const savedMobjs: SavedMobj[] = [];

  for (const t of data.thinkers) {
    switch (t.kind) {
      case 'mobj': {
        const mo: PMobj = {
          x: t.x | 0,
          y: t.y | 0,
          z: t.z | 0,
          angle: t.angle >>> 0,
          momx: t.momx | 0,
          momy: t.momy | 0,
          momz: t.momz | 0,
          radius: t.radius | 0,
          height: t.height | 0,
          floorZ: t.floorZ | 0,
          ceilingZ: t.ceilingZ | 0,
          type: t.type | 0,
          state: t.state | 0,
          tics: t.tics | 0,
          sprite: t.sprite | 0,
          frame: t.frame | 0,
          flags: t.flags | 0,
          health: t.health | 0,
          subSector: 0,
          player: null,
          removed: false,
          target: null,
          tracer: null,
          lastLook: t.lastLook | 0,
          reactionTime: t.reactionTime | 0,
          threshold: t.threshold | 0,
          moveDir: t.moveDir | 0,
          moveCount: t.moveCount | 0,
          spawnPoint: t.spawnPoint ?? { x: (t.x >> 16) | 0, y: (t.y >> 16) | 0, angle: 0, type: 0, options: 0 },
          bnext: null,
          bprev: null,
          snext: null,
          sprev: null,
          sector: null,
          blockIndex: -1,
        };
        P_SetThingPosition(mo);
        P_RestoreMobjThinker(mo);
        mobjs.set(t.id, mo);
        savedMobjs.push(t);
        break;
      }
      case 'door':
        P_RestoreDoor(sim.sectors[t.sector], {
          type: t.type,
          topHeight: t.topHeight | 0,
          speed: t.speed | 0,
          direction: t.direction | 0,
          topWait: t.topWait | 0,
          topCountdown: t.topCountdown | 0,
        });
        break;
      case 'plat':
        P_RestorePlat(sim.sectors[t.sector], {
          speed: t.speed | 0,
          low: t.low | 0,
          high: t.high | 0,
          wait: t.wait | 0,
          count: t.count | 0,
          status: t.status,
          oldStatus: t.oldStatus,
          crush: t.crush,
          tag: t.tag | 0,
          type: t.type,
        });
        break;
      case 'floor':
        P_RestoreFloor(sim.sectors[t.sector], {
          type: t.type,
          crush: t.crush,
          direction: t.direction | 0,
          newSpecial: t.newSpecial | 0,
          texture: t.texture,
          floorDestHeight: t.floorDestHeight | 0,
          speed: t.speed | 0,
        });
        break;
      case 'ceiling':
        P_RestoreCeiling(sim.sectors[t.sector], {
          type: t.type,
          bottomHeight: t.bottomHeight | 0,
          topHeight: t.topHeight | 0,
          speed: t.speed | 0,
          crush: t.crush,
          direction: t.direction | 0,
          tag: t.tag | 0,
          oldDirection: t.oldDirection | 0,
        });
        break;
      case 'lightFlash':
        P_RestoreLightFlash(sim.sectors[t.sector], {
          count: t.count | 0,
          maxLight: t.maxLight | 0,
          minLight: t.minLight | 0,
          maxTime: t.maxTime | 0,
          minTime: t.minTime | 0,
        });
        break;
      case 'strobe':
        P_RestoreStrobe(sim.sectors[t.sector], {
          count: t.count | 0,
          minLight: t.minLight | 0,
          maxLight: t.maxLight | 0,
          darkTime: t.darkTime | 0,
          brightTime: t.brightTime | 0,
        });
        break;
      case 'glow':
        P_RestoreGlow(sim.sectors[t.sector], {
          minLight: t.minLight | 0,
          maxLight: t.maxLight | 0,
          direction: t.direction | 0,
        });
        break;
      case 'fireFlicker':
        P_RestoreFireFlicker(sim.sectors[t.sector], {
          count: t.count | 0,
          maxLight: t.maxLight | 0,
          minLight: t.minLight | 0,
        });
        break;
    }
  }

  // 4. Resolve mobj cross-references (targets, tracers, sector sound targets).
  for (const sm of savedMobjs) {
    const mo = mobjs.get(sm.id)!;
    mo.target = sm.targetId >= 0 ? (mobjs.get(sm.targetId) ?? null) : null;
    mo.tracer = sm.tracerId >= 0 ? (mobjs.get(sm.tracerId) ?? null) : null;
  }
  for (let i = 0; i < sim.sectors.length; i++) {
    const tid = data.sectors[i].soundTargetId;
    sim.sectors[i].soundTarget = tid >= 0 ? (mobjs.get(tid) ?? null) : null;
  }

  // 5. Restore player state.
  const sp = data.player;
  const playerMo = mobjs.get(sp.moId);
  if (!playerMo) throw new Error('Save missing player mobj');

  const player: PPlayer = {
    mo: playerMo,
    message: '',
    viewZ: sp.viewZ | 0,
    viewHeight: sp.viewHeight | 0,
    deltaViewHeight: sp.deltaViewHeight | 0,
    bob: sp.bob | 0,
    health: sp.health | 0,
    state: sp.state | 0,
    armorPoints: sp.armorPoints | 0,
    armorType: sp.armorType | 0,
    ammo: [...sp.ammo],
    maxAmmo: [...sp.maxAmmo],
    weaponOwned: [...sp.weaponOwned],
    readyWeapon: sp.readyWeapon | 0,
    pendingWeapon: sp.pendingWeapon | 0,
    cards: [...sp.cards],
    powers: [...sp.powers],
    attacker: sp.attackerId >= 0 ? (mobjs.get(sp.attackerId) ?? null) : null,
    damageCount: sp.damageCount | 0,
    bonusCount: sp.bonusCount | 0,
    killCount: sp.killCount | 0,
    itemCount: sp.itemCount | 0,
    secretCount: sp.secretCount | 0,
    attackDown: sp.attackDown,
    useDown: sp.useDown,
    backpack: sp.backpack,
    cheatGod: sp.cheatGod,
    cheatNoClip: sp.cheatNoClip,
    psprites: sp.psprites.map((ps) => ({
      state: ps.state | 0,
      tics: ps.tics | 0,
      sx: ps.sx | 0,
      sy: ps.sy | 0,
    })),
    extraLight: sp.extraLight | 0,
    cmd: { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 },
    refire: sp.refire | 0,
    // View pitch and the auto-aim preference are session state, not part of the
    // vanilla save format; game.ts re-applies the user's auto-aim setting on swap.
    pitch: 0,
    autoAim: true,
  };
  playerMo.player = player;
  bare.setPlayer(player);

  // 6. Restore level time and RNG indices.
  P_SetLevelTime(data.levelTime);
  M_SetRandom(data.rndIndex, data.prndIndex);

  return {
    level: {
      map,
      sim,
      player,
      skill: bare.skill,
      fastMonsters: bare.fastMonsters,
      respawnMonsters: bare.respawnMonsters,
      subSectorAt,
      sectorAt,
      exitRequested,
      totalKills: data.totalKills,
      totalItems: data.totalItems,
      totalSecret: data.totalSecret,
    },
    skill: data.skill,
    buttons: data.buttons.map((b) => ({ ...b })),
  };
}

// --- slot storage helpers ---------------------------------------------------

/** Read lightweight metadata for all 6 save slots (null = empty slot). */
export function listSaveSlots(storage: SaveStorage): (SaveSlotMeta | null)[] {
  const out: (SaveSlotMeta | null)[] = [];
  for (let slot = 0; slot < SAVE_SLOTS; slot++) {
    out.push(readSlotMeta(storage, slot));
  }
  return out;
}

function readSlotMeta(storage: SaveStorage, slot: number): SaveSlotMeta | null {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SAVE_SLOTS) return null;
  try {
    const rawData = storage.getItem(slotDataKey(slot));
    if (!rawData) return null;
    const rawMeta = storage.getItem(slotMetaKey(slot));
    if (rawMeta) {
      const m = JSON.parse(rawMeta) as unknown;
      if (isObj(m) && m.v === SAVE_VERSION && isStr(m.description) &&
          isStr(m.mapName) && isInt(m.skill) && typeof m.savedAt === 'number') {
        return {
          slot,
          description: sanitizeSaveDescription(m.description),
          mapName: m.mapName,
          skill: m.skill,
          savedAt: m.savedAt,
        };
      }
    }
    // Fallback if metadata key was absent or stale: recover from full save blob.
    const parsed = JSON.parse(rawData) as unknown;
    if (isObj(parsed) && parsed.magic === SAVE_MAGIC && parsed.version === SAVE_VERSION &&
        isStr(parsed.description) && isStr(parsed.mapName) && isInt(parsed.skill)) {
      return {
        slot,
        description: sanitizeSaveDescription(parsed.description),
        mapName: parsed.mapName,
        skill: parsed.skill,
        savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      };
    }
  } catch {
    // Corrupted JSON or blocked storage: treat slot as empty.
  }
  return null;
}

/** Persist a serialized game to slot 0..5. Returns false if storage fails. */
export function saveToSlot(storage: SaveStorage, slot: number, data: SaveGameData): boolean {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SAVE_SLOTS) return false;
  try {
    const serialized = JSON.stringify(data);
    const meta = JSON.stringify({
      v: SAVE_VERSION,
      description: data.description,
      mapName: data.mapName,
      skill: data.skill,
      savedAt: data.savedAt,
    });
    storage.setItem(slotDataKey(slot), serialized);
    storage.setItem(slotMetaKey(slot), meta);
    return true;
  } catch {
    return false;
  }
}

/** Load and validate a saved game from slot 0..5. Returns null if missing/invalid. */
export function loadFromSlot(storage: SaveStorage, slot: number, wad: Wad): SaveGameData | null {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SAVE_SLOTS) return null;
  try {
    const raw = storage.getItem(slotDataKey(slot));
    if (!raw) return null;
    return P_ValidateSaveData(JSON.parse(raw), wad);
  } catch {
    return null;
  }
}

/** Delete a save slot from storage. */
export function deleteSaveSlot(storage: SaveStorage, slot: number): void {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SAVE_SLOTS) return;
  try {
    storage.removeItem(slotDataKey(slot));
    storage.removeItem(slotMetaKey(slot));
  } catch {
    // Ignore storage errors on cleanup.
  }
}
