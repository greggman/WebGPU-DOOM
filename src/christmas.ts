// Christmas Render Pack procedural 3D environment effects:
//   1. Twinkling 3D hanging catenary Christmas light strands along suitable upper walls
//      (+ festive colored point lights fed into realtime PBR shading)
//   2. Outdoor 3D falling snowflakes strictly bounded inside F_SKY1 sky-ceiling sectors
//   3. Dual WGSL (WebGPU) and GLSL ES 3.00 (WebGL2) shaders for both plain and G-buffer builds
//
// Strictly read-only on DoomMap / subsector geometry — NEVER mutates playsim state or
// calls DOOM's P_Random(), preserving 100% bit-identical DEMO1-DEMO3 determinism.

import type { DoomMap } from './map.js';
import type { Poly } from './geometry.js';
import { subsectorSector } from './geometry.js';
import { mapYToWorldZ } from './level.js';

export const DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL = './texture/christmas/retro/manifest.json';
export const DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL = './texture/christmas/upscaled/manifest.json';
export const DEFAULT_CHRISTMAS_PBR_ORIGINAL_MANIFEST_URL = './texture/christmas/pbr/original/manifest.json';
export const DEFAULT_CHRISTMAS_PBR_UPSCALED_MANIFEST_URL = './texture/christmas/pbr/upscaled/manifest.json';

/** Vertex layout for opaque garland wire + 3D bulb cores: pos(3), color(3), phase(1), kind(1) = 8 floats. */
export const CHRISTMAS_WIRE_FLOATS = 8;
export const CHRISTMAS_WIRE_STRIDE = CHRISTMAS_WIRE_FLOATS * 4;

/** Instance layout for twinkling bulb glow halos: pos(3), radius(1), color(3), phase(1) = 8 floats. */
export const CHRISTMAS_HALO_FLOATS = 8;
export const CHRISTMAS_HALO_STRIDE = CHRISTMAS_HALO_FLOATS * 4;

/** Instance layout for outdoor falling snowflakes: basePos(3), spanH(1), phase(1), speed(1), size(1), sway(1) = 8 floats. */
export const CHRISTMAS_SNOW_FLOATS = 8;
export const CHRISTMAS_SNOW_STRIDE = CHRISTMAS_SNOW_FLOATS * 4;

export interface ChristmasStrandLight {
  readonly sectorIndex: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly intensity: number;
  readonly phase: number;
}

export interface ChristmasWallLightData {
  /** Interleaved opaque geometry for pine garland cords + 3D twinkling bulb cores. */
  readonly wireVertices: Float32Array<ArrayBuffer>;
  readonly wireVertexCount: number;
  /** Per-bulb glowing halo billboard instances. */
  readonly haloInstances: Float32Array<ArrayBuffer>;
  readonly haloCount: number;
  /** Representative dynamic PBR point-light emitters along the strands. */
  readonly strandLights: readonly ChristmasStrandLight[];
  readonly strandCount: number;
  readonly bulbCount: number;
}

export interface ChristmasSnowData {
  /** Per-snowflake GPU instance data (animated 100% in the vertex shader). */
  readonly instances: Float32Array<ArrayBuffer>;
  readonly count: number;
  readonly outdoorSectorCount: number;
  readonly outdoorArea: number;
}

export interface ChristmasLevelData {
  readonly wallLights: ChristmasWallLightData;
  readonly snow: ChristmasSnowData;
}

/** Festive bulb color palette (linear-friendly vibrant RGB): red, emerald, warm gold, ice blue, warm white. */
export const CHRISTMAS_BULB_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [1.00, 0.14, 0.12], // Ruby Red
  [0.12, 0.98, 0.28], // Emerald Green
  [1.00, 0.78, 0.14], // Warm Gold
  [0.20, 0.62, 1.00], // Winter Blue
  [1.00, 0.94, 0.76], // Warm Candle White
];

/** Deterministic Mulberry32 PRNG (completely isolated from DOOM's playsim P_Random). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashMapName(name: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/** Pure twinkle curve shared conceptually with the WGSL/GLSL shaders (0.35..1.0). */
export function evalBulbTwinkle(timeSec: number, phase: number): number {
  const w1 = Math.sin(timeSec * 3.1 + phase * 6.2831853);
  const w2 = Math.sin(timeSec * 5.3 + phase * 17.4);
  const raw = 0.68 + 0.22 * w1 + 0.10 * w2;
  return Math.max(0.35, Math.min(1.0, raw));
}

/** Pure deterministic snowflake world position at `timeSec` (mirrors the GPU vertex shader). */
export function evalSnowflakePos(
  baseX: number,
  floorY: number,
  baseZ: number,
  spanH: number,
  phase: number,
  speed: number,
  swayAmp: number,
  timeSec: number,
): { x: number; y: number; z: number; alpha: number } {
  const safeSpan = Math.max(spanH, 1);
  const raw = phase - (timeSec * speed) / safeSpan;
  const t = raw - Math.floor(raw);
  const y = floorY + t * safeSpan;
  const x = baseX + Math.sin(timeSec * 1.35 + phase * 31.4159) * swayAmp;
  const z = baseZ + Math.cos(timeSec * 1.05 + phase * 23.71) * swayAmp;
  const topFade = Math.min(1, Math.max(0, (1.0 - t) / 0.10));
  const botFade = Math.min(1, Math.max(0, t / 0.08));
  return { x, y, z, alpha: topFade * botFade };
}

/**
 * Exact BSP sector lookup for map-space coordinates (x, y), matching Doom's R_PointInSubsector.
 * Read-only — used once at level load so outdoor snowflakes NEVER spawn or sway indoors.
 */
export function mapSectorAtPoint(map: DoomMap, x: number, y: number): number {
  if (map.nodes.length === 0) {
    return map.subSectors.length > 0 ? subsectorSector(map, 0) : -1;
  }
  let nodeNum = map.nodes.length - 1;
  const NF_SUBSECTOR = 0x8000;
  let guard = 0;
  while ((nodeNum & NF_SUBSECTOR) === 0 && guard++ < 512) {
    const node = map.nodes[nodeNum];
    if (!node) return -1;
    const dx = x - node.x;
    const dy = y - node.y;
    const left = node.dy * dx;
    const right = dy * node.dx;
    const side = right < left ? 0 : 1;
    nodeNum = node.children[side];
  }
  const ssIdx = nodeNum & ~NF_SUBSECTOR;
  if (ssIdx < 0 || ssIdx >= map.subSectors.length) return -1;
  return subsectorSector(map, ssIdx);
}

const SKIP_WALL_PREFIXES = ['SW1', 'SW2', 'EXITSIGN', 'EXITDOOR', 'DOOR', 'BIGDOOR', 'SKY'];

function isDecorativeWallEligible(texName: string): boolean {
  if (!texName || texName === '-') return false;
  const upper = texName.toUpperCase();
  for (const p of SKIP_WALL_PREFIXES) {
    if (upper.startsWith(p)) return false;
  }
  return true;
}

/**
 * Build procedural 3D hanging catenary Christmas light strands along eligible upper walls
 * of a loaded DoomMap (one-sided solid walls with ample ceiling clearance and no switch/door
 * specials). Runs once per level load.
 */
export function extractChristmasWallLights(map: DoomMap): ChristmasWallLightData {
  const wireVerts: number[] = [];
  const haloInsts: number[] = [];
  const strandLights: ChristmasStrandLight[] = [];

  const pushWireVert = (
    x: number, y: number, z: number,
    r: number, g: number, b: number,
    phase: number, kind: number,
  ): void => {
    wireVerts.push(x, y, z, r, g, b, phase, kind);
  };

  // Push an oriented ribbon segment (double-sided quad, slightly angled off wall so visible from all angles)
  const pushCordRibbon = (
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    nx: number, nz: number,
    halfThick: number,
    r: number, g: number, b: number,
    phase: number,
  ): void => {
    // Vertical ribbon facing inward from wall
    pushWireVert(x0, y0 + halfThick, z0, r, g, b, phase, 0);
    pushWireVert(x1, y1 + halfThick, z1, r, g, b, phase, 0);
    pushWireVert(x1, y1 - halfThick, z1, r * 0.72, g * 0.78, b * 0.72, phase, 0);
    pushWireVert(x0, y0 + halfThick, z0, r, g, b, phase, 0);
    pushWireVert(x1, y1 - halfThick, z1, r * 0.72, g * 0.78, b * 0.72, phase, 0);
    pushWireVert(x0, y0 - halfThick, z0, r * 0.72, g * 0.78, b * 0.72, phase, 0);

    // Cross ribbon projecting slightly out from the wall for 3D pine-garland volume
    const ox = nx * halfThick * 0.85;
    const oz = nz * halfThick * 0.85;
    pushWireVert(x0 + ox, y0, z0 + oz, r * 1.12, g * 1.15, b * 1.08, phase, 0);
    pushWireVert(x1 + ox, y1, z1 + oz, r * 1.12, g * 1.15, b * 1.08, phase, 0);
    pushWireVert(x1 - ox, y1, z1 - oz, r * 0.65, g * 0.70, b * 0.65, phase, 0);
    pushWireVert(x0 + ox, y0, z0 + oz, r * 1.12, g * 1.15, b * 1.08, phase, 0);
    pushWireVert(x1 - ox, y1, z1 - oz, r * 0.65, g * 0.70, b * 0.65, phase, 0);
    pushWireVert(x0 - ox, y0, z0 - oz, r * 0.65, g * 0.70, b * 0.65, phase, 0);
  };

  // Push a small crisp 3D octahedron teardrop bulb hanging slightly below the garland wire
  const pushBulbMesh = (
    cx: number, cy: number, cz: number,
    radXZ: number, radY: number,
    r: number, g: number, b: number,
    phase: number,
  ): void => {
    const top: [number, number, number] = [cx, cy + radY * 0.75, cz];
    const bot: [number, number, number] = [cx, cy - radY * 1.35, cz];
    const ring: Array<[number, number, number]> = [
      [cx + radXZ, cy, cz],
      [cx, cy, cz + radXZ],
      [cx - radXZ, cy, cz],
      [cx, cy, cz - radXZ],
    ];
    for (let i = 0; i < 4; i++) {
      const p0 = ring[i];
      const p1 = ring[(i + 1) & 3];
      // Upper socket-to-equator face
      pushWireVert(top[0], top[1], top[2], r * 0.85, g * 0.85, b * 0.85, phase, 1);
      pushWireVert(p0[0], p0[1], p0[2], r, g, b, phase, 1);
      pushWireVert(p1[0], p1[1], p1[2], r, g, b, phase, 1);
      // Lower teardrop tip face
      pushWireVert(p0[0], p0[1], p0[2], r, g, b, phase, 1);
      pushWireVert(bot[0], bot[1], bot[2], Math.min(1, r + 0.25), Math.min(1, g + 0.25), Math.min(1, b + 0.25), phase, 1);
      pushWireVert(p1[0], p1[1], p1[2], r, g, b, phase, 1);
    }
  };

  let strandCount = 0;
  let bulbCount = 0;
  const rng = mulberry32(hashMapName(map.name) ^ 0x1225C415);

  for (let i = 0; i < map.lineDefs.length; i++) {
    const ld = map.lineDefs[i];
    // Only decorate solid one-sided walls with no door/switch/trigger special.
    if (ld.sideNum[1] !== -1 || ld.sideNum[0] < 0) continue;
    if (ld.special !== 0) continue;
    const side = map.sideDefs[ld.sideNum[0]];
    if (!side || !isDecorativeWallEligible(side.midTexture)) continue;
    const sec = map.sectors[side.sector];
    if (!sec) continue;

    const wallH = sec.ceilingHeight - sec.floorHeight;
    if (wallH < 64) continue;

    const v1 = map.vertexes[ld.v1];
    const v2 = map.vertexes[ld.v2];
    if (!v1 || !v2) continue;

    const dxMap = v2.x - v1.x;
    const dyMap = v2.y - v1.y;
    const len = Math.hypot(dxMap, dyMap);
    if (len < 60) continue;

    // In DOOM, the front (right) side of a linedef v1->v2 has inward map normal (dy, -dx)/len.
    // Convert to world space (worldZ = -mapY):
    const wx1 = v1.x, wz1 = mapYToWorldZ(v1.y);
    const wx2 = v2.x, wz2 = mapYToWorldZ(v2.y);
    const nx = dyMap / len;
    const nz = dxMap / len; // -(-dxMap/len) = +dxMap/len

    // Keep the strand cleanly in front of the wall (zero z-fighting) and high near upper trim.
    // Support classic 72-unit rooms (like E1M1 Hangar spawn) with a gentler high swag above eye height!
    const wallOffset = 3.0;
    const isSkyWall = sec.ceilingPic === 'F_SKY1';
    const isLowRoom = wallH < 88;
    const maxAnchorY = isSkyWall
      ? Math.min(sec.ceilingHeight - 16, sec.floorHeight + 112)
      : isLowRoom
        ? sec.ceilingHeight - 5
        : Math.min(sec.ceilingHeight - 10, sec.floorHeight + 124);
    const minAnchorY = isLowRoom ? sec.floorHeight + 58 : sec.floorHeight + 74;
    const anchorY = Math.max(minAnchorY, maxAnchorY);
    if (anchorY >= sec.ceilingHeight - 3) continue;

    // Subdivide long walls into graceful catenary swags (~96..148 units each)
    const numSwags = Math.max(1, Math.min(6, Math.round(len / 120)));
    const margin = Math.min(12, len * 0.1);
    const usableLen = len - margin * 2;
    if (usableLen < 44) continue;
    const swagLen = usableLen / numSwags;
    const sag = isLowRoom
      ? Math.min(8, Math.max(5, swagLen * 0.085))
      : Math.min(18, Math.max(9, swagLen * 0.13));

    for (let s = 0; s < numSwags; s++) {
      const tStart = (margin + s * swagLen) / len;
      const tEnd = (margin + (s + 1) * swagLen) / len;
      const sx0 = wx1 + (wx2 - wx1) * tStart + nx * wallOffset;
      const sz0 = wz1 + (wz2 - wz1) * tStart + nz * wallOffset;
      const sx1 = wx1 + (wx2 - wx1) * tEnd + nx * wallOffset;
      const sz1 = wz1 + (wz2 - wz1) * tEnd + nz * wallOffset;

      const steps = Math.max(6, Math.min(12, Math.round(swagLen / 16)));
      let prevX = sx0;
      let prevY = anchorY;
      let prevZ = sz0;
      const swagPhase = rng();

      // Pine-green garland ribbon segments following parabolic catenary droop
      for (let k = 1; k <= steps; k++) {
        const u = k / steps;
        const droop = 4 * u * (1 - u) * sag;
        const px = sx0 + (sx1 - sx0) * u;
        const py = anchorY - droop;
        const pz = sz0 + (sz1 - sz0) * u;
        // Subtle pine green variation along the garland
        const gVar = 0.85 + 0.25 * ((k & 1) ? 1 : 0);
        pushCordRibbon(
          prevX, prevY, prevZ,
          px, py, pz,
          nx, nz,
          1.7,
          0.07 * gVar, 0.28 * gVar, 0.10 * gVar,
          swagPhase,
        );
        prevX = px; prevY = py; prevZ = pz;
      }

      // Glowing multicolor Christmas bulbs hanging every ~17 map units along the swag
      const numBulbs = Math.max(3, Math.min(9, Math.floor(swagLen / 17)));
      const colorOffset = Math.floor(rng() * CHRISTMAS_BULB_PALETTE.length);
      let sumR = 0, sumG = 0, sumB = 0;
      for (let b = 0; b < numBulbs; b++) {
        const u = (b + 0.5) / numBulbs;
        const droop = 4 * u * (1 - u) * sag;
        const bx = sx0 + (sx1 - sx0) * u + nx * 1.4;
        const by = anchorY - droop - 2.4;
        const bz = sz0 + (sz1 - sz0) * u + nz * 1.4;
        const col = CHRISTMAS_BULB_PALETTE[(colorOffset + b) % CHRISTMAS_BULB_PALETTE.length];
        const phase = rng();
        pushBulbMesh(bx, by, bz, 1.55, 2.35, col[0], col[1], col[2], phase);
        haloInsts.push(bx, by - 0.5, bz, 7.5, col[0], col[1], col[2], phase);
        sumR += col[0]; sumG += col[1]; sumB += col[2];
        bulbCount++;
      }

      // Emit one warm/festive dynamic PBR point light per swag midpoint (pushed off the wall
      // by 18 units so it casts rich colored specular sheen on adjacent metallic walls & floors).
      const midX = (sx0 + sx1) * 0.5 + nx * 18;
      const midY = anchorY - sag * 0.7;
      const midZ = (sz0 + sz1) * 0.5 + nz * 18;
      // Pick one rich festive accent tint per strand (warm gold, crimson, emerald, or icy blue)
      const accent = CHRISTMAS_BULB_PALETTE[(strandCount + colorOffset) % CHRISTMAS_BULB_PALETTE.length];
      const avgR = sumR / numBulbs;
      const avgG = sumG / numBulbs;
      const avgB = sumB / numBulbs;
      strandLights.push({
        sectorIndex: side.sector,
        x: midX,
        y: midY,
        z: midZ,
        radius: 175,
        r: Math.min(1, avgR * 0.55 + accent[0] * 0.45),
        g: Math.min(1, avgG * 0.55 + accent[1] * 0.45),
        b: Math.min(1, avgB * 0.55 + accent[2] * 0.45),
        intensity: 1.35,
        phase: swagPhase,
      });
      strandCount++;
    }
  }

  return {
    wireVertices: new Float32Array(wireVerts),
    wireVertexCount: wireVerts.length / CHRISTMAS_WIRE_FLOATS,
    haloInstances: new Float32Array(haloInsts),
    haloCount: haloInsts.length / CHRISTMAS_HALO_FLOATS,
    strandLights,
    strandCount,
    bulbCount,
  };
}

interface OutdoorTri {
  ax: number; ay: number;
  bx: number; by: number;
  cx: number; cy: number;
  area: number;
  floorY: number;
  ceilY: number;
}

const isSkySector = (map: DoomMap, secIdx: number): boolean => map.sectors[secIdx]?.ceilingPic === 'F_SKY1';

/**
 * Linedefs separating outdoor (F_SKY1) space from indoor space or solid wall, as flat
 * [x1, y1, x2, y2] map-space segments. Any path between an outdoor and an indoor point
 * must cross one of these.
 */
export function outdoorBoundarySegments(map: DoomMap): Float64Array {
  const out: number[] = [];
  for (const ld of map.lineDefs) {
    const front = map.sideDefs[ld.sideNum[0]]?.sector ?? -1;
    const back = ld.sideNum[1] >= 0 ? (map.sideDefs[ld.sideNum[1]]?.sector ?? -1) : -1;
    const frontSky = front >= 0 && isSkySector(map, front);
    const backSky = back >= 0 && isSkySector(map, back);
    if (frontSky === backSky && back >= 0) continue; // both outdoor or both indoor
    if (!frontSky && !backSky) continue;             // one-sided indoor wall
    const a = map.vertexes[ld.v1], b = map.vertexes[ld.v2];
    out.push(a.x, a.y, b.x, b.y);
  }
  return new Float64Array(out);
}

/** Euclidean distance from (x, y) to the nearest segment of `segs` (Infinity when empty). */
export function distanceToSegments(segs: Float64Array, x: number, y: number): number {
  let best = Infinity;
  for (let i = 0; i < segs.length; i += 4) {
    const ax = segs[i], ay = segs[i + 1], bx = segs[i + 2], by = segs[i + 3];
    const ex = bx - ax, ey = by - ay;
    const len2 = ex * ex + ey * ey;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / len2)) : 0;
    const dx = ax + t * ex - x, dy = ay + t * ey - y;
    const d2 = dx * dx + dy * dy;
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

/**
 * Largest horizontal distance a flake's billboard can reach from its base point:
 * x and z sway independently (up to sway on each axis, so sway*sqrt2 diagonally),
 * and the camera-facing quad extends up to size on both its right and up axes.
 */
export function snowflakeMaxReach(sway: number, size: number): number {
  return Math.SQRT2 * (sway + size);
}

/**
 * Extract 3D falling snowflake emitters strictly confined to outdoor F_SKY1 sectors.
 * Every snowflake's base point and full horizontal sway envelope are verified against the
 * map's BSP sectors so snow NEVER falls inside indoor rooms, while remaining fully visible
 * through windows looking out into outdoor courtyards.
 */
export function extractChristmasSnow(map: DoomMap, cells: readonly Poly[][]): ChristmasSnowData {
  const tris: OutdoorTri[] = [];
  const outdoorSectors = new Set<number>();
  let totalArea = 0;

  for (let i = 0; i < cells.length; i++) {
    const poly = cells[i];
    if (!poly || poly.length < 3) continue;
    const secIdx = subsectorSector(map, i);
    const sec = map.sectors[secIdx];
    if (!sec || sec.ceilingPic !== 'F_SKY1') continue;
    if (sec.ceilingHeight <= sec.floorHeight + 12) continue;
    outdoorSectors.add(secIdx);

    for (let k = 1; k < poly.length - 1; k++) {
      const a = poly[0], b = poly[k], c = poly[k + 1];
      const area = Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) * 0.5;
      if (area < 4) continue;
      tris.push({
        ax: a.x, ay: a.y,
        bx: b.x, by: b.y,
        cx: c.x, cy: c.y,
        area,
        floorY: sec.floorHeight,
        ceilY: sec.ceilingHeight,
      });
      totalArea += area;
    }
  }

  if (tris.length === 0 || totalArea <= 0) {
    return {
      instances: new Float32Array(0),
      count: 0,
      outdoorSectorCount: outdoorSectors.size,
      outdoorArea: 0,
    };
  }

  // Cumulative area CDF for uniform area-weighted triangle sampling
  const cdf = new Float64Array(tris.length);
  let acc = 0;
  for (let i = 0; i < tris.length; i++) {
    acc += tris[i].area;
    cdf[i] = acc;
  }

  const targetCount = Math.max(360, Math.min(2200, Math.round(totalArea / 1200)));
  const rng = mulberry32(hashMapName(map.name) ^ 0x5A0FF1A3);
  const insts: number[] = [];

  const isOutdoorPoint = (mx: number, my: number): boolean => {
    const s = mapSectorAtPoint(map, mx, my);
    return s >= 0 && isSkySector(map, s);
  };
  const boundary = outdoorBoundarySegments(map);

  let attempts = 0;
  const maxAttempts = targetCount * 4;
  while (insts.length / CHRISTMAS_SNOW_FLOATS < targetCount && attempts++ < maxAttempts) {
    // Binary search CDF
    const pick = rng() * totalArea;
    let lo = 0, hi = tris.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < pick) lo = mid + 1;
      else hi = mid;
    }
    const tri = tris[lo];

    // Uniform barycentric sample inside triangle
    let u = rng();
    let v = rng();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const w = 1 - u - v;
    const mx = tri.ax * w + tri.bx * u + tri.cx * v;
    const my = tri.ay * w + tri.by * u + tri.cy * v;

    if (!isOutdoorPoint(mx, my)) continue;

    let sway = 3.0 + rng() * 6.5;
    const spanH = Math.max(16, tri.ceilY - tri.floorY);
    const phase = rng();
    const speed = 22 + rng() * 24;
    const size = 2.2 + rng() * 2.6;

    // The whole animated billboard must stay outdoors. A disk around an outdoor point
    // that touches no outdoor/indoor boundary line is entirely outdoors, so cap the sway
    // so the flake's full reach (diagonal sway + quad extent) fits inside that disk.
    const clearance = distanceToSegments(boundary, mx, my);
    const maxSway = (clearance - 0.25) / Math.SQRT2 - size; // 0.25u margin absorbs float32 storage rounding
    if (maxSway < 0) continue; // too close to an indoor edge for even a still flake
    sway = Math.min(sway, maxSway);
    const wz = mapYToWorldZ(my);

    insts.push(mx, tri.floorY, wz, spanH, phase, speed, size, sway);
  }

  return {
    instances: new Float32Array(insts),
    count: insts.length / CHRISTMAS_SNOW_FLOATS,
    outdoorSectorCount: outdoorSectors.size,
    outdoorArea: totalArea,
  };
}

export function extractChristmasLevelData(map: DoomMap, cells: readonly Poly[][]): ChristmasLevelData {
  return {
    wallLights: extractChristmasWallLights(map),
    snow: extractChristmasSnow(map, cells),
  };
}

// ---- Shared WGSL Shaders (WebGPU) -----------------------------------------

export const CHRISTMAS_UNIFORM_BYTES = 112; // mat4x4f (64) + camRight(16) + camUp(16) + params(16)

export const WGSL_CHRISTMAS_WIRE_SHADER = (gb: boolean): string => /* wgsl */ `
struct ChristmasUniforms {
  mvp      : mat4x4f,
  camRight : vec4f,
  camUp    : vec4f,
  params   : vec4f, // x = timeSec, y = retroMode (0 or 1), z = unused, w = unused
};
@group(0) @binding(0) var<uniform> u : ChristmasUniforms;

struct VsIn {
  @location(0) pos   : vec3f,
  @location(1) color : vec3f,
  @location(2) phase : f32,
  @location(3) kind  : f32,
};
struct VsOut {
  @builtin(position) clip : vec4f,
  @location(0) color      : vec3f,
  @location(1) phase      : f32,
  @location(2) kind       : f32,
  @location(3) viewDepth  : f32,
};
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@vertex
fn vs(in : VsIn) -> VsOut {
  var out : VsOut;
  let c = u.mvp * vec4f(in.pos, 1.0);
  out.clip = c;
  out.color = in.color;
  out.phase = in.phase;
  out.kind = in.kind;
  out.viewDepth = c.w;
  return out;
}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  var rgb = in.color;
  if (in.kind > 0.5) {
    let t = u.params.x;
    let w1 = sin(t * 3.1 + in.phase * 6.2831853);
    let w2 = sin(t * 5.3 + in.phase * 17.4);
    let twinkle = clamp(0.68 + 0.22 * w1 + 0.10 * w2, 0.35, 1.0);
    // Warm incandescent core highlight at peak twinkle
    rgb = clamp(in.color * (0.65 + 0.65 * twinkle) + vec3f(0.18 * twinkle * twinkle), vec3f(0.0), vec3f(1.0));
  }
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(0.0, 1.0, 0.0, in.viewDepth); o.mval = vec4u(0u, 0u, 0u, 4u); return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

export const WGSL_CHRISTMAS_HALO_SHADER = (gb: boolean): string => /* wgsl */ `
struct ChristmasUniforms {
  mvp      : mat4x4f,
  camRight : vec4f,
  camUp    : vec4f,
  params   : vec4f,
};
@group(0) @binding(0) var<uniform> u : ChristmasUniforms;

struct Inst {
  @builtin(vertex_index) vi : u32,
  @location(0) posRad : vec4f, // xyz = bulb pos, w = radius
  @location(1) colPh  : vec4f, // rgb = bulb color, w = phase
};
struct VsOut {
  @builtin(position) clip : vec4f,
  @location(0) uv         : vec2f,
  @location(1) color      : vec3f,
  @location(2) twinkle    : f32,
  @location(3) viewDepth  : f32,
};
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@vertex
fn vs(in : Inst) -> VsOut {
  var corners = array(vec2f(-1,-1), vec2f(1,-1), vec2f(1,1), vec2f(-1,-1), vec2f(1,1), vec2f(-1,1));
  let c = corners[in.vi];
  let t = u.params.x;
  let ph = in.colPh.w;
  let twinkle = clamp(0.68 + 0.22 * sin(t * 3.1 + ph * 6.2831853) + 0.10 * sin(t * 5.3 + ph * 17.4), 0.35, 1.0);
  let r = in.posRad.w * (0.78 + 0.36 * twinkle);
  let world = in.posRad.xyz + u.camRight.xyz * (c.x * r) + u.camUp.xyz * (c.y * r);
  let clip = u.mvp * vec4f(world, 1.0);
  var out : VsOut;
  out.clip = clip;
  out.uv = c;
  out.color = in.colPh.rgb;
  out.twinkle = twinkle;
  out.viewDepth = clip.w;
  return out;
}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let d = length(in.uv);
  if (d >= 1.0) { discard; }
  let falloff = pow(1.0 - d, 2.2);
  let star = exp(-abs(in.uv.x) * 8.0) * exp(-abs(in.uv.y) * 2.5)
           + exp(-abs(in.uv.y) * 8.0) * exp(-abs(in.uv.x) * 2.5);
  let alpha = clamp((falloff * 0.72 + star * 0.22) * in.twinkle, 0.0, 0.92);
  let rgb = clamp(in.color * 1.15 + vec3f(0.28 * falloff), vec3f(0.0), vec3f(1.0));
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, alpha); o.nd = vec4f(0.0, 0.0, 0.0, in.viewDepth); o.mval = vec4u(0u, 0u, 0u, 4u); return o;' : 'return vec4f(rgb, alpha);'}
}
`;

export const WGSL_CHRISTMAS_SNOW_SHADER = (gb: boolean): string => /* wgsl */ `
struct ChristmasUniforms {
  mvp      : mat4x4f,
  camRight : vec4f,
  camUp    : vec4f,
  params   : vec4f, // x = timeSec, y = retroMode
};
@group(0) @binding(0) var<uniform> u : ChristmasUniforms;

struct Inst {
  @builtin(vertex_index) vi : u32,
  @location(0) baseSpan : vec4f, // x, floorY, z, spanH
  @location(1) motion   : vec4f, // phase, speed, size, swayAmp
};
struct VsOut {
  @builtin(position) clip : vec4f,
  @location(0) uv         : vec2f,
  @location(1) fade       : f32,
  @location(2) spin       : f32,
  @location(3) viewDepth  : f32,
};
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@vertex
fn vs(in : Inst) -> VsOut {
  var corners = array(vec2f(-1,-1), vec2f(1,-1), vec2f(1,1), vec2f(-1,-1), vec2f(1,1), vec2f(-1,1));
  let c = corners[in.vi];
  let tSec = u.params.x;
  let spanH = max(in.baseSpan.w, 1.0);
  let phase = in.motion.x;
  let speed = in.motion.y;
  let sz = in.motion.z;
  let sway = in.motion.w;

  let frac = fract(phase - (tSec * speed) / spanH);
  let y = in.baseSpan.y + frac * spanH;
  let x = in.baseSpan.x + sin(tSec * 1.35 + phase * 31.4159) * sway;
  let z = in.baseSpan.z + cos(tSec * 1.05 + phase * 23.71) * sway;

  let world = vec3f(x, y, z) + u.camRight.xyz * (c.x * sz) + u.camUp.xyz * (c.y * sz);
  let clip = u.mvp * vec4f(world, 1.0);
  let topFade = 1.0 - smoothstep(0.90, 1.0, frac);
  let botFade = smoothstep(0.0, 0.08, frac);

  var out : VsOut;
  out.clip = clip;
  out.uv = c;
  out.fade = topFade * botFade;
  out.spin = tSec * 0.9 + phase * 6.2831853;
  out.viewDepth = clip.w;
  return out;
}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  var p = in.uv;
  if (u.params.y > 0.5) {
    // Crisp retro pixel-art snowflake quantization in retro Christmas packs
    p = floor(p * 4.5 + 0.5) / 4.5;
  }
  let cs = cos(in.spin);
  let sn = sin(in.spin);
  let q = vec2f(p.x * cs - p.y * sn, p.x * sn + p.y * cs);
  let r = length(q);
  if (r >= 1.0) { discard; }

  // 6-pointed crystal star + soft snow core
  let ang = atan2(q.y, q.x);
  let star = 0.5 + 0.5 * cos(ang * 6.0);
  let edge = mix(0.42, 0.94, pow(star, 2.4));
  let crystal = 1.0 - smoothstep(edge * 0.35, edge, r);
  let core = exp(-r * r * 3.8);
  let mask = clamp(crystal * 0.72 + core * 0.55, 0.0, 1.0);
  if (mask < 0.08) { discard; }

  let distFade = clamp(1.0 - max(in.viewDepth - 1400.0, 0.0) / 1400.0, 0.25, 1.0);
  let alpha = clamp(mask * in.fade * distFade * 0.90, 0.0, 0.95);
  let rgb = mix(vec3f(0.84, 0.93, 1.0), vec3f(1.0, 1.0, 1.0), core);
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, alpha); o.nd = vec4f(0.0, 0.0, 0.0, in.viewDepth); o.mval = vec4u(0u, 0u, 0u, 4u); return o;' : 'return vec4f(rgb, alpha);'}
}
`;

// ---- Shared GLSL ES 3.00 Shaders (WebGL2) ---------------------------------

const glGbDecl = (gb: boolean): string =>
  gb ? 'layout(location=0) out vec4 fragColor; layout(location=1) out vec4 o_nd; layout(location=2) out uvec4 o_meta;' : 'out vec4 fragColor;';

export const GLSL_CHRISTMAS_WIRE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 a_pos;
layout(location=1) in vec3 a_color;
layout(location=2) in float a_phase;
layout(location=3) in float a_kind;
uniform mat4 u_mvp;
out vec3 v_color; out float v_phase; out float v_kind; out float v_depth;
void main() {
  vec4 c = u_mvp * vec4(a_pos, 1.0);
  gl_Position = c;
  v_color = a_color; v_phase = a_phase; v_kind = a_kind; v_depth = c.w;
}`;

export const GLSL_CHRISTMAS_WIRE_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int;
uniform float u_time;
in vec3 v_color; in float v_phase; in float v_kind; in float v_depth;
${glGbDecl(gb)}
void main() {
  vec3 rgb = v_color;
  if (v_kind > 0.5) {
    float w1 = sin(u_time * 3.1 + v_phase * 6.2831853);
    float w2 = sin(u_time * 5.3 + v_phase * 17.4);
    float twinkle = clamp(0.68 + 0.22 * w1 + 0.10 * w2, 0.35, 1.0);
    rgb = clamp(v_color * (0.65 + 0.65 * twinkle) + vec3(0.18 * twinkle * twinkle), vec3(0.0), vec3(1.0));
  }
  fragColor = vec4(rgb, 1.0);
  ${gb ? 'o_nd = vec4(0.0, 1.0, 0.0, v_depth); o_meta = uvec4(0u, 0u, 0u, 4u);' : ''}
}`;

export const GLSL_CHRISTMAS_HALO_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 a_posRad;
layout(location=1) in vec4 a_colPh;
uniform mat4 u_mvp; uniform vec3 u_camRight; uniform vec3 u_camUp; uniform float u_time;
out vec2 v_uv; out vec3 v_color; out float v_twinkle; out float v_depth;
void main() {
  vec2 corners[6] = vec2[6](vec2(-1,-1), vec2(1,-1), vec2(1,1), vec2(-1,-1), vec2(1,1), vec2(-1,1));
  vec2 c = corners[gl_VertexID];
  float ph = a_colPh.w;
  float twinkle = clamp(0.68 + 0.22 * sin(u_time * 3.1 + ph * 6.2831853) + 0.10 * sin(u_time * 5.3 + ph * 17.4), 0.35, 1.0);
  float r = a_posRad.w * (0.78 + 0.36 * twinkle);
  vec3 world = a_posRad.xyz + u_camRight * (c.x * r) + u_camUp * (c.y * r);
  vec4 clip = u_mvp * vec4(world, 1.0);
  gl_Position = clip;
  v_uv = c; v_color = a_colPh.rgb; v_twinkle = twinkle; v_depth = clip.w;
}`;

export const GLSL_CHRISTMAS_HALO_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int;
uniform int u_cutoutOnly;
in vec2 v_uv; in vec3 v_color; in float v_twinkle; in float v_depth;
${glGbDecl(gb)}
void main() {
  float d = length(v_uv);
  if (d >= 1.0) discard;
  float falloff = pow(1.0 - d, 2.2);
  float star = exp(-abs(v_uv.x) * 8.0) * exp(-abs(v_uv.y) * 2.5)
             + exp(-abs(v_uv.y) * 8.0) * exp(-abs(v_uv.x) * 2.5);
  float alpha = clamp((falloff * 0.72 + star * 0.22) * v_twinkle, 0.0, 0.92);
  if (u_cutoutOnly != 0 && alpha < 0.35) discard;
  vec3 rgb = clamp(v_color * 1.15 + vec3(0.28 * falloff), vec3(0.0), vec3(1.0));
  fragColor = vec4(rgb, u_cutoutOnly != 0 ? 1.0 : alpha);
  ${gb ? 'o_nd = vec4(0.0, 0.0, 0.0, v_depth); o_meta = uvec4(0u, 0u, 0u, 4u);' : ''}
}`;

export const GLSL_CHRISTMAS_SNOW_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 a_baseSpan;
layout(location=1) in vec4 a_motion;
uniform mat4 u_mvp; uniform vec3 u_camRight; uniform vec3 u_camUp; uniform float u_time;
out vec2 v_uv; out float v_fade; out float v_spin; out float v_depth;
void main() {
  vec2 corners[6] = vec2[6](vec2(-1,-1), vec2(1,-1), vec2(1,1), vec2(-1,-1), vec2(1,1), vec2(-1,1));
  vec2 c = corners[gl_VertexID];
  float spanH = max(a_baseSpan.w, 1.0);
  float phase = a_motion.x;
  float speed = a_motion.y;
  float sz = a_motion.z;
  float sway = a_motion.w;
  float frac = fract(phase - (u_time * speed) / spanH);
  float y = a_baseSpan.y + frac * spanH;
  float x = a_baseSpan.x + sin(u_time * 1.35 + phase * 31.4159) * sway;
  float z = a_baseSpan.z + cos(u_time * 1.05 + phase * 23.71) * sway;
  vec3 world = vec3(x, y, z) + u_camRight * (c.x * sz) + u_camUp * (c.y * sz);
  vec4 clip = u_mvp * vec4(world, 1.0);
  gl_Position = clip;
  v_uv = c;
  v_fade = (1.0 - smoothstep(0.90, 1.0, frac)) * smoothstep(0.0, 0.08, frac);
  v_spin = u_time * 0.9 + phase * 6.2831853;
  v_depth = clip.w;
}`;

export const GLSL_CHRISTMAS_SNOW_FS = (gb: boolean): string => `#version 300 es
precision highp float; precision highp int;
uniform float u_retroMode;
uniform int u_cutoutOnly;
in vec2 v_uv; in float v_fade; in float v_spin; in float v_depth;
${glGbDecl(gb)}
void main() {
  vec2 p = v_uv;
  if (u_retroMode > 0.5) {
    p = floor(p * 4.5 + 0.5) / 4.5;
  }
  float cs = cos(v_spin);
  float sn = sin(v_spin);
  vec2 q = vec2(p.x * cs - p.y * sn, p.x * sn + p.y * cs);
  float r = length(q);
  if (r >= 1.0) discard;
  float ang = atan(q.y, q.x);
  float star = 0.5 + 0.5 * cos(ang * 6.0);
  float edge = mix(0.42, 0.94, pow(star, 2.4));
  float crystal = 1.0 - smoothstep(edge * 0.35, edge, r);
  float core = exp(-r * r * 3.8);
  float mask = clamp(crystal * 0.72 + core * 0.55, 0.0, 1.0);
  if (mask < 0.08) discard;
  float distFade = clamp(1.0 - max(v_depth - 1400.0, 0.0) / 1400.0, 0.25, 1.0);
  float alpha = clamp(mask * v_fade * distFade * 0.90, 0.0, 0.95);
  if (u_cutoutOnly != 0 && alpha < 0.30) discard;
  vec3 rgb = mix(vec3(0.84, 0.93, 1.0), vec3(1.0, 1.0, 1.0), core);
  fragColor = vec4(rgb, u_cutoutOnly != 0 ? 1.0 : alpha);
  ${gb ? 'o_nd = vec4(0.0, 0.0, 0.0, v_depth); o_meta = uvec4(0u, 0u, 0u, 4u);' : ''}
}`;
