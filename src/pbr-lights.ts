// Read-only dynamic & static light extractor + view-frustum culling helpers
// for realtime PBR rendering.
//
// Reads live playsim mobj/sector state WITHOUT mutating anything or touching RNG
// (`prndindex`), preserving 100% bit-identical DEMO1-DEMO3 determinism.

import type { Poly } from './geometry.js';
import type { DoomMap } from './map.js';
import { subsectorSector } from './geometry.js';
import type { PPlayer } from './p_local.js';
import type { PlaysimMap } from './p_setup.js';
import type { LiquidSectorBounds, WorldBounds } from './level.js';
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

export interface PbrCameraFrustum {
  cx: number;
  cy: number;
  cz: number;
  fx: number;
  fy: number;
  fz: number;
  rx: number;
  ry: number;
  rz: number;
  ux: number;
  uy: number;
  uz: number;
  tanX: number;
  tanY: number;
  hypotX: number;
  hypotY: number;
  maxDist: number;
}

/** Build an exact camera-space view frustum for conservative sphere / AABB culling. */
export function buildCameraFrustum(
  camPos: readonly number[],
  camFwd: readonly number[],
  camRight: readonly number[],
  camUp: readonly number[],
  tanHalfX: number,
  tanHalfY: number,
  maxDist = 20000,
): PbrCameraFrustum {
  const fl = Math.hypot(camFwd[0], camFwd[1], camFwd[2]) || 1;
  const rl = Math.hypot(camRight[0], camRight[1], camRight[2]) || 1;
  const ul = Math.hypot(camUp[0], camUp[1], camUp[2]) || 1;
  return {
    cx: camPos[0],
    cy: camPos[1],
    cz: camPos[2],
    fx: camFwd[0] / fl,
    fy: camFwd[1] / fl,
    fz: camFwd[2] / fl,
    rx: camRight[0] / rl,
    ry: camRight[1] / rl,
    rz: camRight[2] / rl,
    ux: camUp[0] / ul,
    uy: camUp[1] / ul,
    uz: camUp[2] / ul,
    tanX: tanHalfX,
    tanY: tanHalfY,
    hypotX: Math.hypot(1, tanHalfX),
    hypotY: Math.hypot(1, tanHalfY),
    maxDist,
  };
}

/** Exact conservative sphere-vs-frustum test: returns false ONLY when the entire
 *  sphere (x, y, z, radius) lies strictly outside at least one frustum plane. */
export function isSphereInFrustum(
  fr: PbrCameraFrustum,
  x: number,
  y: number,
  z: number,
  radius: number,
): boolean {
  const dx = x - fr.cx;
  const dy = y - fr.cy;
  const dz = z - fr.cz;
  const fz = dx * fr.fx + dy * fr.fy + dz * fr.fz;
  if (fz + radius < 0 || fz - radius > fr.maxDist) return false;
  const fx = dx * fr.rx + dy * fr.ry + dz * fr.rz;
  const xLim = fz * fr.tanX + radius * fr.hypotX;
  if (fx > xLim || -fx > xLim) return false;
  const fy = dx * fr.ux + dy * fr.uy + dz * fr.uz;
  const yLim = fz * fr.tanY + radius * fr.hypotY;
  if (fy > yLim || -fy > yLim) return false;
  return true;
}

/** Exact conservative AABB-vs-frustum test using the inward-most p-vertex per plane.
 *  Returns false ONLY when the entire box lies strictly outside at least one plane. */
export function isAabbInFrustum(fr: PbrCameraFrustum, box: WorldBounds | null): boolean {
  if (!box) return false;
  // Plane helper: inward normal (nx, ny, nz) through camera origin (cx, cy, cz),
  // plane equation dot(n, P - camPos) >= dMin.
  const testPlane = (nx: number, ny: number, nz: number, dMin: number): boolean => {
    const px = nx >= 0 ? box.maxX : box.minX;
    const py = ny >= 0 ? box.maxY : box.minY;
    const pz = nz >= 0 ? box.maxZ : box.minZ;
    return (px - fr.cx) * nx + (py - fr.cy) * ny + (pz - fr.cz) * nz >= dMin;
  };
  // Near: dot(fwd, P - cam) >= 0
  if (!testPlane(fr.fx, fr.fy, fr.fz, 0)) return false;
  // Far: dot(-fwd, P - cam) >= -maxDist
  if (!testPlane(-fr.fx, -fr.fy, -fr.fz, -fr.maxDist)) return false;
  // Left: dot(right + tanX * fwd, P - cam) >= 0
  if (!testPlane(fr.rx + fr.tanX * fr.fx, fr.ry + fr.tanX * fr.fy, fr.rz + fr.tanX * fr.fz, 0)) return false;
  // Right: dot(-right + tanX * fwd, P - cam) >= 0
  if (!testPlane(-fr.rx + fr.tanX * fr.fx, -fr.ry + fr.tanX * fr.fy, -fr.rz + fr.tanX * fr.fz, 0)) return false;
  // Bottom: dot(up + tanY * fwd, P - cam) >= 0
  if (!testPlane(fr.ux + fr.tanY * fr.fx, fr.uy + fr.tanY * fr.fy, fr.uz + fr.tanY * fr.fz, 0)) return false;
  // Top: dot(-up + tanY * fwd, P - cam) >= 0
  if (!testPlane(-fr.ux + fr.tanY * fr.fx, -fr.uy + fr.tanY * fr.fy, -fr.uz + fr.tanY * fr.fz, 0)) return false;
  return true;
}

/** Query DOOM's precomputed REJECT sector-visibility lump (p_sight.c).
 *  Returns true ONLY when `reject` guarantees zero line-of-sight between `fromSector` and `toSector`. */
export function isSectorRejected(
  reject: Uint8Array | undefined,
  sectorCount: number,
  fromSector: number,
  toSector: number,
): boolean {
  if (!reject || reject.length === 0 || fromSector < 0 || toSector < 0 || fromSector >= sectorCount || toSector >= sectorCount) {
    return false;
  }
  const bit = fromSector * sectorCount + toSector;
  const byteIdx = bit >> 3;
  if (byteIdx >= reject.length) return false;
  return (reject[byteIdx] & (1 << (bit & 7))) !== 0;
}

/** True if at least one liquid sector AABB is both REJECT-visible from `viewerSector` and intersects `fr`. */
export function isAnyLiquidVisible(
  fr: PbrCameraFrustum,
  boxes: readonly LiquidSectorBounds[],
  reject?: Uint8Array,
  sectorCount = 0,
  viewerSector = -1,
): boolean {
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    if (viewerSector >= 0 && isSectorRejected(reject, sectorCount, viewerSector, b.sectorIndex)) continue;
    if (isAabbInFrustum(fr, b)) return true;
  }
  return false;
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
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly intensity: number;
  readonly radius: number;
  readonly yOffset: number;
  readonly flicker?: boolean;
}

// Pre-allocated immutable light specs (zero per-frame heap allocations during mobj traversal).
const SPEC_TROOPSHOT: ThingLightSpec  = { r: 1.0, g: 0.48, b: 0.12, intensity: 3.4, radius: 220, yOffset: 10 };
const SPEC_HEADSHOT: ThingLightSpec   = { r: 1.0, g: 0.30, b: 0.24, intensity: 3.4, radius: 220, yOffset: 12 };
const SPEC_BRUISERSHOT: ThingLightSpec = { r: 0.38, g: 1.0, b: 0.22, intensity: 3.8, radius: 240, yOffset: 14 };
const SPEC_ROCKET: ThingLightSpec     = { r: 1.0, g: 0.55, b: 0.16, intensity: 4.2, radius: 260, yOffset: 10 };
const SPEC_PLASMA: ThingLightSpec     = { r: 0.28, g: 0.72, b: 1.0, intensity: 3.8, radius: 220, yOffset: 10 };
const SPEC_BFG: ThingLightSpec        = { r: 0.25, g: 1.0, b: 0.32, intensity: 4.8, radius: 300, yOffset: 14 };
const SPEC_FOG: ThingLightSpec        = { r: 0.35, g: 1.0, b: 0.42, intensity: 3.6, radius: 220, yOffset: 24 };
const SPEC_BARREL_EXP: ThingLightSpec = { r: 1.0, g: 0.52, b: 0.15, intensity: 4.6, radius: 280, yOffset: 24 };
const SPEC_BARREL: ThingLightSpec     = { r: 0.32, g: 0.95, b: 0.22, intensity: 0.72, radius: 115, yOffset: 30 };
const SPEC_KEY_BLUE: ThingLightSpec   = { r: 0.22, g: 0.55, b: 1.0, intensity: 0.9, radius: 110, yOffset: 14 };
const SPEC_KEY_RED: ThingLightSpec    = { r: 1.0, g: 0.22, b: 0.18, intensity: 0.9, radius: 110, yOffset: 14 };
const SPEC_KEY_YEL: ThingLightSpec    = { r: 1.0, g: 0.85, b: 0.20, intensity: 0.9, radius: 110, yOffset: 14 };
const SPEC_SOUL: ThingLightSpec       = { r: 0.30, g: 0.70, b: 1.0, intensity: 1.25, radius: 140, yOffset: 24 };
const SPEC_MEGA: ThingLightSpec       = { r: 0.95, g: 0.78, b: 0.35, intensity: 1.25, radius: 140, yOffset: 24 };
const SPEC_LAMP: ThingLightSpec       = { r: 0.96, g: 0.95, b: 0.85, intensity: 2.35, radius: 240, yOffset: 44 };
const SPEC_CANDLE: ThingLightSpec     = { r: 1.0, g: 0.68, b: 0.28, intensity: 2.1, radius: 210, yOffset: 38, flicker: true };
const SPEC_TORCH_RED: ThingLightSpec  = { r: 1.0, g: 0.42, b: 0.14, intensity: 2.5, radius: 240, yOffset: 44, flicker: true };
const SPEC_TORCH_BLU: ThingLightSpec  = { r: 0.28, g: 0.62, b: 1.0, intensity: 2.5, radius: 240, yOffset: 44, flicker: true };
const SPEC_TORCH_GRN: ThingLightSpec  = { r: 0.28, g: 1.0, b: 0.34, intensity: 2.5, radius: 240, yOffset: 44, flicker: true };
const SPEC_PUFF: ThingLightSpec       = { r: 1.0, g: 0.75, b: 0.35, intensity: 1.6, radius: 110, yOffset: 6 };
const SPEC_FULLBRIGHT: ThingLightSpec = { r: 1.0, g: 0.62, b: 0.24, intensity: 2.2, radius: 175, yOffset: 34 };

function classifyThingLight(type: number, spriteName: string, fullbright: boolean): ThingLightSpec | null {
  switch (type) {
    case MT.MT_TROOPSHOT: return SPEC_TROOPSHOT;
    case MT.MT_HEADSHOT: return SPEC_HEADSHOT;
    case MT.MT_BRUISERSHOT: return SPEC_BRUISERSHOT;
    case MT.MT_ROCKET: return SPEC_ROCKET;
    case MT.MT_PLASMA:
    case MT.MT_ARACHPLAZ: return SPEC_PLASMA;
    case MT.MT_BFG:
    case MT.MT_EXTRABFG: return SPEC_BFG;
    case MT.MT_TFOG:
    case MT.MT_IFOG: return SPEC_FOG;
    case MT.MT_BARREL:
      return (fullbright || spriteName === 'BEXP') ? SPEC_BARREL_EXP : SPEC_BARREL;
    case MT.MT_MISC4:
    case MT.MT_MISC9: return SPEC_KEY_BLUE;
    case MT.MT_MISC5:
    case MT.MT_MISC8: return SPEC_KEY_RED;
    case MT.MT_MISC6:
    case MT.MT_MISC7: return SPEC_KEY_YEL;
    case MT.MT_MISC12:
    case MT.MT_INV: return SPEC_SOUL;
    case MT.MT_MEGA: return SPEC_MEGA;
    default: break;
  }

  if (spriteName === 'COLU' || spriteName === 'TLMP' || spriteName === 'TLP2') return SPEC_LAMP;
  if (spriteName === 'CAND' || spriteName === 'CBRA') return SPEC_CANDLE;
  if (spriteName === 'TRED' || spriteName === 'SMRT' || spriteName === 'FCAN') return SPEC_TORCH_RED;
  if (spriteName === 'TBLU' || spriteName === 'SMBT') return SPEC_TORCH_BLU;
  if (spriteName === 'TGRN' || spriteName === 'SMGT') return SPEC_TORCH_GRN;
  if (spriteName === 'PUFF') return SPEC_PUFF;
  if (fullbright) return SPEC_FULLBRIGHT;
  return null;
}

// Reusable candidate pool to keep per-frame light collection GC-free.
const candidatePool: LightCandidate[] = [];
const activeCandidates: LightCandidate[] = [];

function pushCandidate(
  count: number,
  x: number, y: number, z: number, radius: number,
  r: number, g: number, b: number, intensity: number, score: number,
): number {
  let c = candidatePool[count];
  if (!c) {
    c = { x: 0, y: 0, z: 0, radius: 0, r: 0, g: 0, b: 0, intensity: 0, score: 0 };
    candidatePool[count] = c;
  }
  c.x = x; c.y = y; c.z = z; c.radius = radius;
  c.r = r; c.g = g; c.b = b; c.intensity = intensity; c.score = score;
  activeCandidates[count] = c;
  return count + 1;
}

export interface ChristmasPbrLightOptions {
  readonly strandLights?: readonly ChristmasStrandLight[];
  readonly holidayMonsters?: boolean;
}

/**
 * Collect up to MAX_PBR_LIGHTS (24) dynamic & sector lights around the camera
 * into caller-owned Float32Arrays without mutating playsim state.
 * When `frustum` is provided, lights whose sphere of influence lies strictly
 * outside the camera frustum are culled on the CPU before upload.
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
  frustum?: PbrCameraFrustum,
  viewerSector = -1,
  christmas?: ChristmasPbrLightOptions,
): number {
  const cx = camPos[0];
  const cy = camPos[1];
  const cz = camPos[2];
  const reject = sim.source.reject;
  const numSectors = sim.sectors.length;
  let nCand = 0;

  // 1. Player muzzle flash (triggered when weapon sets extraLight > 0)
  if (player.extraLight > 0) {
    const fx = camFwd[0];
    const fy = camFwd[1];
    const fz = camFwd[2];
    const flashInt = 3.2 + Math.min(2, player.extraLight) * 1.4;
    nCand = pushCandidate(
      nCand,
      cx + fx * 22, cy - 4 + fy * 22, cz + fz * 22, 320,
      1.0, 0.68, 0.26, flashInt, 1e6,
    );
  }

  // 2. Live thing lights (projectiles, torches, lamps, explosions, barrels, firing monsters)
  for (let s = 0; s < numSectors; s++) {
    const sectorRej = viewerSector >= 0 && isSectorRejected(reject, numSectors, viewerSector, s);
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
          const spillReach = spec.radius + 64;
          if (sectorRej && dist2 >= spillReach * spillReach) {
            mo = mo.snext;
            continue;
          }
          const maxReach = spec.radius + 900;
          if (dist2 < maxReach * maxReach && (!frustum || isSphereInFrustum(frustum, wx, wy, wz, spec.radius))) {
            const flick = spec.flicker ? 0.88 + 0.14 * Math.sin(timeSec * 14.0 + wx * 0.13 + wz * 0.09) : 1.0;
            const intensity = spec.intensity * flick;
            nCand = pushCandidate(
              nCand,
              wx, wy, wz, spec.radius,
              spec.r, spec.g, spec.b, intensity,
              (intensity * spec.radius) / (1.0 + dist2 * 0.0001),
            );
          }
        }
      }
      mo = mo.snext;
    }
  }

  // 3. Static ceiling fixtures & nukage pools (modulated by live sector lightLevel)
  for (let i = 0; i < staticLights.length; i++) {
    const sl = staticLights[i];
    const dx = sl.x - cx;
    const dy = sl.y - cy;
    const dz = sl.z - cz;
    const dist2 = dx * dx + dy * dy + dz * dz;
    const spillReach = sl.radius + 64;
    if (viewerSector >= 0 && dist2 >= spillReach * spillReach && isSectorRejected(reject, numSectors, viewerSector, sl.sectorIndex)) {
      continue;
    }
    const maxReach = sl.radius + 900;
    if (dist2 < maxReach * maxReach && (!frustum || isSphereInFrustum(frustum, sl.x, sl.y, sl.z, sl.radius))) {
      const sec = sim.sectors[sl.sectorIndex];
      const secScale = sec ? Math.max(0.12, sec.lightLevel / 255) : 0.7;
      const intensity = sl.intensity * secScale;
      nCand = pushCandidate(
        nCand,
        sl.x, sl.y, sl.z, sl.radius,
        sl.r, sl.g, sl.b, intensity,
        (intensity * sl.radius * 0.55) / (1.0 + dist2 * 0.0001),
      );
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
      if (dist2 < maxReach * maxReach && (!frustum || isSphereInFrustum(frustum, hl.x, hl.y, hl.z, hl.radius))) {
        const tw = evalBulbTwinkle(timeSec, hl.phase);
        const intensity = hl.intensity * (0.65 + 0.50 * tw);
        nCand = pushCandidate(
          nCand,
          hl.x, hl.y, hl.z, hl.radius,
          hl.r, hl.g, hl.b, intensity,
          (intensity * hl.radius * 0.78) / (1.0 + dist2 * 0.00014),
        );
      }
    }
  }

  activeCandidates.length = nCand;
  if (nCand > MAX_PBR_LIGHTS) {
    activeCandidates.sort((a, b) => b.score - a.score);
  }

  const count = Math.min(nCand, MAX_PBR_LIGHTS);
  for (let i = 0; i < count; i++) {
    const c = activeCandidates[i];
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
