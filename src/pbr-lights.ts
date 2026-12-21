// Read-only dynamic & static light extractor for realtime PBR rendering.
//
// Reads live playsim mobj/sector state WITHOUT mutating anything or touching RNG
// (`prndindex`), preserving 100% bit-identical DEMO1-DEMO3 determinism.

import type { Poly } from './geometry.js';
import type { DoomMap } from './map.js';
import { subsectorSector } from './geometry.js';
import type { PPlayer } from './p_local.js';
import type { PlaysimMap } from './p_setup.js';
import { MT, sprNames, states } from './info.js';
import { FRACUNIT } from './m_fixed.js';
import { MAX_PBR_LIGHTS } from './pbr.js';
import { evalBulbTwinkle, type ChristmasStrandLight } from './christmas.js';

export interface StaticSectorLight {
  sectorIndex: number;
  x: number;
  y: number;
  z: number;
  radius: number;
  r: number;
  g: number;
  b: number;
  intensity: number;
  kind: 'ceiling' | 'nukage';
}

interface LightCandidate {
  x: number;
  y: number;
  z: number;
  radius: number;
  r: number;
  g: number;
  b: number;
  intensity: number;
  score: number;
}

const CEILING_LIGHT_FLATS = new Set([
  'TLITE6_1', 'TLITE6_4', 'TLITE6_5', 'TLITE6_6',
  'CEIL3_5', 'FLAT2', 'FLAT22', 'CEIL1_2', 'CEIL1_3',
]);

const NUKAGE_FLATS = new Set(['NUKAGE1', 'NUKAGE2', 'NUKAGE3']);

/**
 * Extract static ceiling light fixtures and radioactive nukage pool centers once
 * per level (from the immutable DoomMap + recovered subsector cells).
 * Runtime intensity scales with each sector's live `lightLevel` so flickering
 * sectors animate naturally in PBR!
 */
export function extractStaticSectorLights(map: DoomMap, cells: Poly[][]): StaticSectorLight[] {
  interface Accum {
    sumX: number;
    sumZ: number;
    count: number;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  }
  const bySector = new Map<number, Accum>();

  for (let i = 0; i < cells.length; i++) {
    const poly = cells[i];
    if (!poly || poly.length < 3) continue;
    const secNum = subsectorSector(map, i);
    const sec = map.sectors[secNum];
    if (!sec) continue;
    const isLight = CEILING_LIGHT_FLATS.has(sec.ceilingPic);
    const isNukage = NUKAGE_FLATS.has(sec.floorPic);
    if (!isLight && !isNukage) continue;

    let acc = bySector.get(secNum);
    if (!acc) {
      acc = {
        sumX: 0, sumZ: 0, count: 0,
        minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity,
      };
      bySector.set(secNum, acc);
    }
    for (const p of poly) {
      const wz = -p.y;
      acc.sumX += p.x;
      acc.sumZ += wz;
      acc.count++;
      if (p.x < acc.minX) acc.minX = p.x;
      if (p.x > acc.maxX) acc.maxX = p.x;
      if (wz < acc.minZ) acc.minZ = wz;
      if (wz > acc.maxZ) acc.maxZ = wz;
    }
  }

  const out: StaticSectorLight[] = [];
  for (const [secNum, acc] of bySector) {
    if (acc.count === 0) continue;
    const sec = map.sectors[secNum];
    const cx = acc.sumX / acc.count;
    const cz = acc.sumZ / acc.count;
    const span = Math.max(acc.maxX - acc.minX, acc.maxZ - acc.minZ, 64);

    if (CEILING_LIGHT_FLATS.has(sec.ceilingPic)) {
      const isWarm = sec.ceilingPic === 'TLITE6_5' || sec.ceilingPic === 'TLITE6_6';
      out.push({
        sectorIndex: secNum,
        x: cx,
        y: Math.max(sec.floorHeight + 16, sec.ceilingHeight - 26),
        z: cz,
        radius: Math.min(360, Math.max(210, span * 1.45)),
        r: isWarm ? 1.0 : 0.96,
        g: isWarm ? 0.78 : 0.94,
        b: isWarm ? 0.50 : 0.88,
        intensity: 1.45,
        kind: 'ceiling',
      });
    } else if (NUKAGE_FLATS.has(sec.floorPic)) {
      out.push({
        sectorIndex: secNum,
        x: cx,
        y: sec.floorHeight + 24,
        z: cz,
        radius: Math.min(380, Math.max(200, span * 0.9)),
        r: 0.25,
        g: 1.0,
        b: 0.18,
        intensity: 1.35,
        kind: 'nukage',
      });
    }
  }
  return out;
}

interface ThingLightSpec {
  r: number;
  g: number;
  b: number;
  intensity: number;
  radius: number;
  yOffset: number;
  flicker?: boolean;
}

function classifyThingLight(type: number, spriteName: string, fullbright: boolean): ThingLightSpec | null {
  switch (type) {
    case MT.MT_TROOPSHOT:
      return { r: 1.0, g: 0.48, b: 0.12, intensity: 3.4, radius: 220, yOffset: 10 };
    case MT.MT_HEADSHOT:
      return { r: 1.0, g: 0.30, b: 0.24, intensity: 3.4, radius: 220, yOffset: 12 };
    case MT.MT_BRUISERSHOT:
      return { r: 0.38, g: 1.0, b: 0.22, intensity: 3.8, radius: 240, yOffset: 14 };
    case MT.MT_ROCKET:
      return { r: 1.0, g: 0.55, b: 0.16, intensity: 4.2, radius: 260, yOffset: 10 };
    case MT.MT_PLASMA:
    case MT.MT_ARACHPLAZ:
      return { r: 0.28, g: 0.72, b: 1.0, intensity: 3.8, radius: 220, yOffset: 10 };
    case MT.MT_BFG:
    case MT.MT_EXTRABFG:
      return { r: 0.25, g: 1.0, b: 0.32, intensity: 4.8, radius: 300, yOffset: 14 };
    case MT.MT_TFOG:
    case MT.MT_IFOG:
      return { r: 0.35, g: 1.0, b: 0.42, intensity: 3.6, radius: 220, yOffset: 24 };
    case MT.MT_BARREL:
      if (fullbright || spriteName === 'BEXP') {
        return { r: 1.0, g: 0.52, b: 0.15, intensity: 4.6, radius: 280, yOffset: 24 };
      }
      return { r: 0.32, g: 0.95, b: 0.22, intensity: 0.72, radius: 115, yOffset: 30 };
    case MT.MT_MISC4: // Blue keycard
    case MT.MT_MISC9: // Blue skull
      return { r: 0.22, g: 0.55, b: 1.0, intensity: 0.9, radius: 110, yOffset: 14 };
    case MT.MT_MISC5: // Red keycard
    case MT.MT_MISC8: // Red skull
      return { r: 1.0, g: 0.22, b: 0.18, intensity: 0.9, radius: 110, yOffset: 14 };
    case MT.MT_MISC6: // Yellow keycard
    case MT.MT_MISC7: // Yellow skull
      return { r: 1.0, g: 0.85, b: 0.20, intensity: 0.9, radius: 110, yOffset: 14 };
    case MT.MT_MISC12: // Soulsphere
    case MT.MT_INV: // Invuln
      return { r: 0.30, g: 0.70, b: 1.0, intensity: 1.25, radius: 140, yOffset: 24 };
    case MT.MT_MEGA:
      return { r: 0.95, g: 0.78, b: 0.35, intensity: 1.25, radius: 140, yOffset: 24 };
    default:
      break;
  }

  // Lamp / torch / candle / candelabra / burning barrel sprite prefixes
  if (spriteName === 'COLU' || spriteName === 'TLMP' || spriteName === 'TLP2') {
    return { r: 0.96, g: 0.95, b: 0.85, intensity: 2.35, radius: 240, yOffset: 44 };
  }
  if (spriteName === 'CAND' || spriteName === 'CBRA') {
    return { r: 1.0, g: 0.68, b: 0.28, intensity: 2.1, radius: 210, yOffset: 38, flicker: true };
  }
  if (spriteName === 'TRED' || spriteName === 'SMRT' || spriteName === 'FCAN') {
    return { r: 1.0, g: 0.42, b: 0.14, intensity: 2.5, radius: 240, yOffset: 44, flicker: true };
  }
  if (spriteName === 'TBLU' || spriteName === 'SMBT') {
    return { r: 0.28, g: 0.62, b: 1.0, intensity: 2.5, radius: 240, yOffset: 44, flicker: true };
  }
  if (spriteName === 'TGRN' || spriteName === 'SMGT') {
    return { r: 0.28, g: 1.0, b: 0.34, intensity: 2.5, radius: 240, yOffset: 44, flicker: true };
  }
  if (spriteName === 'PUFF') {
    return { r: 1.0, g: 0.75, b: 0.35, intensity: 1.6, radius: 110, yOffset: 6 };
  }

  // Any fullbright enemy attack frame emits a brief fiery flash
  if (fullbright) {
    return { r: 1.0, g: 0.62, b: 0.24, intensity: 2.2, radius: 175, yOffset: 34 };
  }
  return null;
}

export interface ChristmasPbrLightOptions {
  readonly strandLights?: readonly ChristmasStrandLight[];
  readonly holidayMonsters?: boolean;
}

/**
 * Collect up to MAX_PBR_LIGHTS (24) dynamic & sector lights around the camera
 * into caller-owned Float32Arrays without mutating playsim state.
 */
export function collectPbrLights(
  sim: PlaysimMap,
  player: PPlayer,
  staticLights: readonly StaticSectorLight[],
  camPos: readonly number[],
  camFwd: readonly number[],
  timeSec: number,
  outPosRad: Float32Array,
  outColInt: Float32Array,
  christmas?: ChristmasPbrLightOptions,
): number {
  const cx = camPos[0];
  const cy = camPos[1];
  const cz = camPos[2];
  const candidates: LightCandidate[] = [];

  // 1. Player muzzle flash (triggered when weapon sets extraLight > 0)
  if (player.extraLight > 0) {
    const fx = camFwd[0];
    const fy = camFwd[1];
    const fz = camFwd[2];
    const flashInt = 3.2 + Math.min(2, player.extraLight) * 1.4;
    candidates.push({
      x: cx + fx * 22,
      y: cy - 4 + fy * 22,
      z: cz + fz * 22,
      radius: 320,
      r: 1.0,
      g: 0.68,
      b: 0.26,
      intensity: flashInt,
      score: 1e6,
    });
  }

  // 2. Live thing lights (projectiles, torches, lamps, explosions, barrels, firing monsters)
  for (let s = 0; s < sim.sectors.length; s++) {
    let mo = sim.sectors[s].thingList;
    while (mo) {
      if (!mo.player) {
        const st = states[mo.state];
        const sprName = st ? sprNames[st.sprite] : '';
        let spec = classifyThingLight(mo.type, sprName, Boolean(st?.fullbright));
        // Festive holiday monster glows (fairy-lit Imps, Rudolph Pinky nose, Krampus Baron)
        if (!spec && christmas?.holidayMonsters && mo.health > 0) {
          if (mo.type === MT.MT_TROOP) {
            const hue = Math.sin(timeSec * 2.6 + (mo.x / FRACUNIT) * 0.05);
            spec = {
              r: hue > 0 ? 1.0 : 0.25,
              g: 0.72,
              b: hue < 0 ? 0.95 : 0.22,
              intensity: 1.05,
              radius: 135,
              yOffset: 34,
              flicker: true,
            };
          } else if (mo.type === MT.MT_SERGEANT) {
            spec = { r: 1.0, g: 0.12, b: 0.10, intensity: 1.35, radius: 130, yOffset: 32, flicker: true };
          } else if (mo.type === MT.MT_BRUISER) {
            spec = { r: 0.95, g: 0.35, b: 0.18, intensity: 1.45, radius: 170, yOffset: 44, flicker: true };
          }
        }
        if (spec) {
          const wx = mo.x / FRACUNIT;
          const wy = mo.z / FRACUNIT + spec.yOffset;
          const wz = -(mo.y / FRACUNIT);
          const dx = wx - cx;
          const dy = wy - cy;
          const dz = wz - cz;
          const dist2 = dx * dx + dy * dy + dz * dz;
          const maxReach = spec.radius + 900;
          if (dist2 < maxReach * maxReach) {
            const flick = spec.flicker ? 0.88 + 0.14 * Math.sin(timeSec * 14.0 + wx * 0.13 + wz * 0.09) : 1.0;
            const intensity = spec.intensity * flick;
            candidates.push({
              x: wx,
              y: wy,
              z: wz,
              radius: spec.radius,
              r: spec.r,
              g: spec.g,
              b: spec.b,
              intensity,
              score: (intensity * spec.radius) / (1.0 + dist2 * 0.0001),
            });
          }
        }
      }
      mo = mo.snext;
    }
  }

  // 3. Static ceiling fixtures & nukage pools (modulated by live sector lightLevel)
  for (let i = 0; i < staticLights.length; i++) {
    const sl = staticLights[i];
    const sec = sim.sectors[sl.sectorIndex];
    const secScale = sec ? Math.max(0.12, sec.lightLevel / 255) : 0.7;
    const dx = sl.x - cx;
    const dy = sl.y - cy;
    const dz = sl.z - cz;
    const dist2 = dx * dx + dy * dy + dz * dz;
    const maxReach = sl.radius + 900;
    if (dist2 < maxReach * maxReach) {
      const intensity = sl.intensity * secScale;
      candidates.push({
        x: sl.x,
        y: sl.y,
        z: sl.z,
        radius: sl.radius,
        r: sl.r,
        g: sl.g,
        b: sl.b,
        intensity,
        score: (intensity * sl.radius * 0.55) / (1.0 + dist2 * 0.0001),
      });
    }
  }

  // 4. Twinkling Christmas wall light strands (active only for Christmas Render Packs)
  const holidayStrands = christmas?.strandLights;
  if (holidayStrands && holidayStrands.length > 0) {
    for (let i = 0; i < holidayStrands.length; i++) {
      const hl = holidayStrands[i];
      const dx = hl.x - cx;
      const dy = hl.y - cy;
      const dz = hl.z - cz;
      const dist2 = dx * dx + dy * dy + dz * dz;
      const maxReach = hl.radius + 520;
      if (dist2 < maxReach * maxReach) {
        const tw = evalBulbTwinkle(timeSec, hl.phase);
        const intensity = hl.intensity * (0.65 + 0.50 * tw);
        candidates.push({
          x: hl.x,
          y: hl.y,
          z: hl.z,
          radius: hl.radius,
          r: hl.r,
          g: hl.g,
          b: hl.b,
          intensity,
          score: (intensity * hl.radius * 0.78) / (1.0 + dist2 * 0.00014),
        });
      }
    }
  }

  if (candidates.length > MAX_PBR_LIGHTS) {
    candidates.sort((a, b) => b.score - a.score);
  }

  const count = Math.min(candidates.length, MAX_PBR_LIGHTS);
  for (let i = 0; i < count; i++) {
    const c = candidates[i];
    const o = i * 4;
    outPosRad[o + 0] = c.x;
    outPosRad[o + 1] = c.y;
    outPosRad[o + 2] = c.z;
    outPosRad[o + 3] = c.radius;
    outColInt[o + 0] = c.r;
    outColInt[o + 1] = c.g;
    outColInt[o + 2] = c.b;
    outColInt[o + 3] = c.intensity;
  }
  return count;
}
