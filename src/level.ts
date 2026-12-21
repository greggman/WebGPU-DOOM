// Renderable geometry for a level. Floors/ceilings from the recovered BSP cells
// (replacing r_plane.c's visplanes), walls from segs (replacing r_segs.c's
// column loop). Everything lands in one interleaved buffer with a texture-array
// layer per vertex, so the level draws in a single call.

import type { Wad } from './wad.js';
import type { DoomMap } from './map.js';
import { buildSubsectorPolys, subsectorSector } from './geometry.js';
import { loadTextures, type Texture } from './textures.js';
import { ML_DONTPEGTOP, ML_DONTPEGBOTTOM } from './map.js';
import { FRACUNIT } from './m_fixed.js';
import { resolveAnims, type LayerAnim } from './p_anim.js';
import { LIGHT_MOD_FLAT, wallFakeContrast } from './lighting.js';
import { extractStaticSectorLights, type StaticSectorLight } from './pbr-lights.js';
import { extractChristmasLevelData, type ChristmasLevelData } from './christmas.js';
import {
  classifySurfaces, switchTextures, packSurface, isLiquidFlat, SPC_MOVING, SPC_SWITCH, SPC_FLOOR_ONLY,
  SURF_FLOOR, SURF_CEILING, SURF_WALL_UPPER, SURF_WALL_MIDDLE, SURF_WALL_LOWER, SURF_WALL_SOLID,
  type SurfaceClass,
} from './surfaceid.js';

/**
 * DOOM's map is X-east / Y-north with Z up; the renderer is Y-up. Mapping
 * map-Y straight to world-Z is an axis SWAP — determinant -1 — which mirrors
 * the whole world: facing east, your right hand points north. Negating restores
 * determinant +1, so the level renders the way it was drawn and turning left
 * looks like turning left.
 *
 * Every map->world conversion must go through this. Winding flips too, but
 * cullMode is 'none', so nothing else has to change.
 */
export const mapYToWorldZ = (y: number): number => -y;

/**
 * Bytes per world vertex: pos.xyz, uv.xy, sector, layer, lightMod — plus the
 * packed surface meta (surfaceid.ts) in G-buffer builds, which is the only
 * consumer. Both backends build their vertex layout from this, so the layout
 * is described in exactly one place.
 */
export const vertexStride = (surfaceMeta: boolean): number => (surfaceMeta ? 36 : 32);

export interface LevelGeometry {
  /** pos.xyz, uv.xy, sector, layer, lightMod [, surface meta] — vertexStride() bytes. */
  vertices: Float32Array<ArrayBuffer>;
  count: number;
  /** Depth-tested sky polygons (pos.xyz, 12 bytes/vert) for F_SKY1 ceilings,
   *  floors, and sky-both-sides height steps — prevents tall rooms behind low
   *  outdoor sky ceilings from bleeding through the sky. */
  skyVertices: Float32Array<ArrayBuffer>;
  skyCount: number;
  /** Every texture referenced, in layer order. */
  textures: Texture[];
  /** Array layer of the sky texture — no sidedef references it, so it's forced in. */
  skyLayer: number;
  /** Animated flats/textures, as layer sequences the renderer cycles per tic. */
  anims: LayerAnim[];
  /** Static ceiling light fixtures & nukage pool centers for realtime PBR. */
  staticLights: StaticSectorLight[];
  /** Christmas Render Pack 3D wall light strands & outdoor F_SKY1 snow emitters. */
  christmas: ChristmasLevelData;
}

/** g_game.c: sky is SKY1..SKY4 by episode (Doom 1) or SKY1/2/3 by map (Doom II). */
export function skyTextureName(mapName: string): string {
  const ep = /^E(\d)M\d$/i.exec(mapName);
  if (ep) return `SKY${ep[1]}`;
  const d2 = /^MAP(\d{2})$/i.exec(mapName);
  if (d2) {
    const n = parseInt(d2[1], 10);
    if (n < 12) return 'SKY1';
    if (n < 21) return 'SKY2';
    return 'SKY3';
  }
  return 'SKY1';
}

// Light is NOT baked into the vertex any more — the vertex carries the SECTOR
// INDEX, and the shader looks up that sector's current light each frame from a
// storage buffer. That's what lets flickering lights animate without rebuilding
// geometry (they change every few tics; a rebuild each time would cost far more
// than the lookup).

/** Raw 64x64 flat -> rg8uint. Flats have no header and are always opaque. */
function flatToTexture(name: string, lump: Uint8Array): Texture {
  const data = new Uint8Array(64 * 64 * 2);
  for (let i = 0; i < 64 * 64; i++) {
    data[i * 2 + 0] = lump[i] ?? 0;
    data[i * 2 + 1] = 255;
  }
  // Flats anchor at their corner, not a sprite-style offset.
  return { name, width: 64, height: 64, data, masked: false, leftOffset: 0, topOffset: 0, category: 'flats' };
}

/** Switch partner: SW1* <-> SW2*, matching p_switch.ts P_InitSwitchList. */
function switchPartner(name: string): string | null {
  if (name.startsWith('SW1')) return 'SW2' + name.slice(3);
  if (name.startsWith('SW2')) return 'SW1' + name.slice(3);
  return null;
}

/**
 * Build the level's triangles. `wallTex` is passed in rather than loaded here:
 * compositing 125 textures costs ~10ms and must not be repeated when geometry
 * is rebuilt for a moving sector.
 */
interface GeoCache {
  textures: Texture[];
  /** Separate namespaces: flats (64x64) and walls (e.g. STEP1/STEP2 32x8) can share names. */
  flatLayerOf: Map<string, number>;
  wallLayerOf: Map<string, number>;
  cells: ReturnType<typeof buildSubsectorPolys>;
  skyLayer: number;
  anims: LayerAnim[];
  scratch: Float32Array;
  skyScratch: Float32Array;
  /** Per-sector/per-line SPC_* masks. Static for the level (see classifySurfaces),
   *  so a door/lift rebuild reuses them. Null when the build wants no meta. */
  surfaces: SurfaceClass | null;
  /** Wall texture names that are one half of an SW1/SW2 switch pair. */
  switches: Set<string>;
  staticLights: StaticSectorLight[];
  christmas: ChristmasLevelData;
}

// Per-map cache of everything that does NOT change when a sector's height moves:
// the texture->layer assignment, the subsector polygons, the sky layer, and a
// reusable output buffer. A door/lift rebuild then only re-reads heights and
// re-fills vertices — no re-triangulation, no texture re-decode, no growing a JS
// array and reallocating a Float32Array. Keyed by the map object, which is GC'd
// with the level, so the entry clears on a level swap.
const geoCache = new WeakMap<DoomMap, GeoCache>();

function buildGeoCache(wad: Wad, map: DoomMap, wallTex: Map<string, Texture>, surfaceMeta: boolean): GeoCache {
  const textures: Texture[] = [];
  const flatLayerOf = new Map<string, number>();
  const wallLayerOf = new Map<string, number>();
  const registerLayer = (table: Map<string, number>, t: Texture): number => {
    let l = table.get(t.name);
    if (l === undefined) { l = textures.length; textures.push(t); table.set(t.name, l); }
    return l;
  };
  const flatLayerFor = (pic: string): number => {
    const existing = flatLayerOf.get(pic);
    if (existing !== undefined) return existing;
    if (pic === 'F_SKY1' || wad.checkNumForName(pic) < 0) return -1;
    return registerLayer(flatLayerOf, flatToTexture(pic, wad.lump(pic)));
  };
  const wallLayerFor = (t: Texture): number => registerLayer(wallLayerOf, t);

  // Stable texture->layer assignment: register EVERY texture the level references
  // in a fixed order that does NOT depend on which geometry is currently visible.
  // Load-bearing — the atlas uploads ONCE but geometry rebuilds when a sector
  // moves; encounter-order layers would shift as a door reveals wall quads and
  // point the stale atlas at the wrong texture ("wrong until the door closes").
  //
  // Flats and walls live in separate layer tables because DOOM keeps flat lumps
  // and TEXTURE1/2 wall textures in disjoint namespaces (STEP1 and STEP2 exist
  // in both as 64x64 floor flats and 32x8 stair-riser wall textures).
  for (const sec of map.sectors) {
    flatLayerFor(sec.floorPic);
    flatLayerFor(sec.ceilingPic);
  }
  for (const side of map.sideDefs) {
    for (const name of [side.topTexture, side.bottomTexture, side.midTexture]) {
      if (name === '-') continue;
      const t = wallTex.get(name);
      if (!t) continue;
      wallLayerFor(t);
      // Pre-register the SW1<->SW2 partner so activating a switch never misses
      // the atlas on geometry rebuild (missing layer -> NaN -> layer 0 flat).
      const partner = switchPartner(name);
      if (partner) {
        const pt = wallTex.get(partner);
        if (pt) wallLayerFor(pt);
      }
    }
  }
  // The sky is drawn by a full-screen pass, so no sidedef claims its layer.
  const skyName = skyTextureName(map.name);
  const skyTex = wallTex.get(skyName) ?? wallTex.get('SKY1');
  if (!skyTex) throw new Error(`no sky texture (${skyName})`);
  const skyLayer = wallLayerFor(skyTex);

  // Animated surfaces: whenever the level uses ANY frame of an animation, force
  // its whole frame sequence into the atlas (only the base frame is normally
  // referenced) and record the layer sequence. The renderer cycles them via a
  // translation buffer, so no geometry rebuild is needed — like DOOM's
  // flattranslation[]/texturetranslation[].
  const anims: LayerAnim[] = [];
  for (const anim of resolveAnims(wad, [...wallTex.keys()])) {
    const table = anim.istexture ? wallLayerOf : flatLayerOf;
    if (!anim.names.some((n) => table.has(n))) continue; // no surface uses it
    const layers = anim.names.map((n) => {
      if (anim.istexture) {
        const tex = wallTex.get(n);
        return tex ? wallLayerFor(tex) : -1;
      }
      return flatLayerFor(n);
    });
    if (layers.every((l) => l >= 0)) anims.push({ layers, speed: anim.speed });
  }

  const cells = buildSubsectorPolys(map);
  const cache: GeoCache = {
    textures, flatLayerOf, wallLayerOf, cells, skyLayer, anims,
    scratch: new Float32Array(1 << 17),
    skyScratch: new Float32Array(1 << 14),
    surfaces: surfaceMeta ? classifySurfaces(map) : null,
    switches: surfaceMeta ? switchTextures(wallTex.keys()) : new Set(),
    staticLights: extractStaticSectorLights(map, cells),
    christmas: extractChristmasLevelData(map, cells),
  };
  geoCache.set(map, cache);
  return cache;
}

/**
 * Build (or rebuild) the level's renderable vertices. Everything invariant to
 * sector height is cached per map (buildGeoCache); a rebuild after a door or
 * lift moves only re-reads heights and re-fills a reused buffer.
 */
export function buildLevelGeometry(
  wad: Wad,
  map: DoomMap,
  wallTex: Map<string, Texture>,
  surfaceMeta = false,
): LevelGeometry {
  const cache = geoCache.get(map) ?? buildGeoCache(wad, map, wallTex, surfaceMeta);
  const { textures, flatLayerOf, wallLayerOf, cells, skyLayer, anims, surfaces, switches, staticLights, christmas } = cache;

  // 8 floats, or 9 with the packed surface meta the G-buffer builds consume.
  const F = vertexStride(surfaceMeta) / 4;
  let scratch = cache.scratch;
  let n = 0;
  const vert = (
    x: number, y: number, z: number,
    u: number, v: number,
    light: number, layer: number, lightMod: number, meta: number,
  ): void => {
    if (n + F > scratch.length) {
      const grown = new Float32Array(scratch.length * 2);
      grown.set(scratch);
      scratch = cache.scratch = grown;
    }
    scratch[n] = x; scratch[n + 1] = y; scratch[n + 2] = z;
    scratch[n + 3] = u; scratch[n + 4] = v; scratch[n + 5] = light; scratch[n + 6] = layer;
    scratch[n + 7] = lightMod;
    if (surfaceMeta) scratch[n + 8] = meta;
    n += F;
  };

  let skyScratch = cache.skyScratch;
  let sn = 0;
  const skyVert = (x: number, y: number, z: number): void => {
    if (sn + 3 > skyScratch.length) {
      const grown = new Float32Array(skyScratch.length * 2);
      grown.set(skyScratch);
      skyScratch = cache.skyScratch = grown;
    }
    skyScratch[sn] = x; skyScratch[sn + 1] = y; skyScratch[sn + 2] = z;
    sn += 3;
  };

  // ---- floors and ceilings ------------------------------------------------
  for (let i = 0; i < cells.length; i++) {
    const poly = cells[i];
    if (!poly || poly.length < 3) continue;
    const secNum = subsectorSector(map, i);
    const sec = map.sectors[secNum];
    if (!sec) continue;
    const light = secNum; // sector index; shader resolves live light

    const secFlags = surfaces ? surfaces.sector[secNum] : 0;

    for (const [pic, height, flip, kind, flags] of [
      [sec.floorPic, sec.floorHeight, false, SURF_FLOOR, secFlags],
      // The ceiling still MOVES with a door or crusher, but it is not the plane
      // you stand on, so it drops damage/secret (see SPC_FLOOR_ONLY).
      [sec.ceilingPic, sec.ceilingHeight, true, SURF_CEILING, secFlags & ~SPC_FLOOR_ONLY],
    ] as const) {
      if (pic === 'F_SKY1') {
        // Emit sky plane as depth-tested polygon (CCW facing inward: downward
        // for ceilings, upward for floors) so sky occludes tall rooms behind it
        // while back-face culling prevents viewing a low sky ceiling from above.
        for (let k = 1; k < poly.length - 1; k++) {
          const tri = flip ? [poly[k + 1], poly[k], poly[0]] : [poly[0], poly[k], poly[k + 1]];
          for (const p of tri) skyVert(p.x, height, mapYToWorldZ(p.y));
        }
        continue;
      }
      const layer = flatLayerOf.get(pic); // pre-registered by buildGeoCache
      if (layer === undefined) continue;
      const meta = packSurface(kind, flags, kind === SURF_FLOOR && isLiquidFlat(pic));

      // The cell is convex by construction, so a fan needs no triangulator.
      for (let k = 1; k < poly.length - 1; k++) {
        const tri = flip ? [poly[k + 1], poly[k], poly[0]] : [poly[0], poly[k], poly[k + 1]];
        // r_plane.c R_MapPlane: ds_xfrac = map_x, ds_yfrac = -map_y, so flat
        // rows advance southward (increasing world Z = -p.y), keeping flats
        // right-side up when viewed facing North.
        for (const p of tri) {
          const z = mapYToWorldZ(p.y);
          vert(p.x, height, z, p.x / 64, z / 64, light, layer, LIGHT_MOD_FLAT, meta);
        }
      }
    }
  }

  // ---- walls --------------------------------------------------------------
  for (const seg of map.segs) {
    const ld = map.lineDefs[seg.lineDef];
    if (!ld) continue;
    const front = map.sideDefs[ld.sideNum[seg.side]];
    if (!front) continue;
    const frontSec = map.sectors[front.sector];
    if (!frontSec) continue;

    const backSideNum = ld.sideNum[seg.side ^ 1];
    const backSecNum = backSideNum >= 0 ? map.sideDefs[backSideNum]?.sector ?? -1 : -1;
    const backSec = backSecNum >= 0 ? map.sectors[backSecNum] : undefined;

    const a = map.vertexes[seg.v1], b = map.vertexes[seg.v2];
    if (!a || !b) continue;
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen === 0) continue;

    const light = front.sector; // sector index; shader resolves live light
    // r_segs.c R_StoreWallRange: orthogonal fake contrast (-1 E/W, +1 N/S, 0 diag).
    const lightMod = wallFakeContrast(a.x, a.y, b.x, b.y);
    // r_segs.c: u starts at the sidedef offset plus the seg's distance along
    // its linedef, then advances by world distance across the seg.
    const u0 = front.textureOffset + seg.offset;

    // What this wall DOES: the line's own special, plus only the MOVING flags of
    // the sectors on either side — behind it is the door closet or lift shaft
    // you are looking AT (where the door face and lift front are), in front is
    // the one you are standing in (a door's own track walls).
    //
    // Deliberately NOT the sector's DAMAGE/SECRET — see SPC_FLOOR_ONLY.
    const wallFlags = surfaces
      ? surfaces.line[seg.lineDef]
        | (surfaces.sector[front.sector] & SPC_MOVING)
        | (backSec ? surfaces.sector[backSecNum] & SPC_MOVING : 0)
      : 0;

    const quad = (name: string, topH: number, botH: number, textureTop: number, kind: number): void => {
      if (topH <= botH) return;
      const t = wallTex.get(name);
      if (!t) return;
      const layer = wallLayerOf.get(t.name); // pre-registered by buildGeoCache
      if (layer === undefined) return;
      // A switch is per-QUAD, not per-line: only whichever of the three texture
      // slots wears the SW1/SW2 graphic is the thing you press.
      const meta = packSurface(kind, wallFlags | (switches.has(name) ? SPC_SWITCH : 0));

      const uL = u0 / t.width, uR = (u0 + segLen) / t.width;
      const vT = (textureTop - topH) / t.height, vB = (textureTop - botH) / t.height;

      const az = mapYToWorldZ(a.y);
      const bz = mapYToWorldZ(b.y);
      vert(a.x, topH, az, uL, vT, light, layer, lightMod, meta);
      vert(b.x, topH, bz, uR, vT, light, layer, lightMod, meta);
      vert(b.x, botH, bz, uR, vB, light, layer, lightMod, meta);
      vert(a.x, topH, az, uL, vT, light, layer, lightMod, meta);
      vert(b.x, botH, bz, uR, vB, light, layer, lightMod, meta);
      vert(a.x, botH, az, uL, vB, light, layer, lightMod, meta);
    };

    if (!backSec) {
      // One-sided: midtexture spans floor to ceiling. r_segs.c: DONTPEGBOTTOM
      // puts the texture's bottom at the floor, else its top at the ceiling.
      const t = wallTex.get(front.midTexture);
      if (t) {
        const top = ld.flags & ML_DONTPEGBOTTOM
          ? frontSec.floorHeight + t.height
          : frontSec.ceilingHeight;
        quad(front.midTexture, frontSec.ceilingHeight, frontSec.floorHeight, top + front.rowOffset, SURF_WALL_SOLID);
      }
      continue;
    }

    // Upper: front ceiling above back ceiling — unless BOTH ceilings are the sky.
    //
    // r_segs.c R_StoreWallRange, "hack to allow height changes in outdoor areas":
    //
    //   if (frontsector->ceilingpic == skyflatnum
    //    && backsector->ceilingpic == skyflatnum)
    //       worldtop = worldhigh;
    //
    // which makes the `worldhigh < worldtop` test below it false, so vanilla
    // never draws the top texture there. It lets a mapper step the ceiling down
    // across an outdoor line without the drop becoming a visible wall: the sky
    // is a backdrop, not a surface, so there is nothing for the wall to sit
    // under. Skip the quad and the sky pass fills those pixels instead.
    //
    // Six lines on E1M1 alone rely on it, including the 192-unit STARTAN3 slab
    // that otherwise hangs over the hallway at (2488,-3648).
    // Instead of skipping completely, emit a front-facing CCW sky quad so tall
    // indoor geometry behind the lower outdoor sector is cleanly occluded.
    const skyBothSides = frontSec.ceilingPic === 'F_SKY1' && backSec.ceilingPic === 'F_SKY1';
    if (skyBothSides && frontSec.ceilingHeight > backSec.ceilingHeight) {
      const az = mapYToWorldZ(a.y), bz = mapYToWorldZ(b.y);
      const topH = frontSec.ceilingHeight, botH = backSec.ceilingHeight;
      skyVert(a.x, topH, az); skyVert(b.x, botH, bz); skyVert(b.x, topH, bz);
      skyVert(a.x, topH, az); skyVert(a.x, botH, az); skyVert(b.x, botH, bz);
    } else if (!skyBothSides && frontSec.ceilingHeight > backSec.ceilingHeight && front.topTexture !== '-') {
      const t = wallTex.get(front.topTexture);
      if (t) {
        const top = ld.flags & ML_DONTPEGTOP
          ? frontSec.ceilingHeight
          : backSec.ceilingHeight + t.height;
        quad(front.topTexture, frontSec.ceilingHeight, backSec.ceilingHeight, top + front.rowOffset, SURF_WALL_UPPER);
      }
    }

    // Lower: front floor below back floor (likewise emit sky quad if both floors are F_SKY1).
    // r_segs.c R_StoreWallRange: when both ceilings are sky, vanilla sets
    // worldtop = worldhigh (backSec.ceilingHeight) before computing
    // rw_bottomtexturemid for ML_DONTPEGBOTTOM.
    const skyFloorsBoth = frontSec.floorPic === 'F_SKY1' && backSec.floorPic === 'F_SKY1';
    if (skyFloorsBoth && frontSec.floorHeight < backSec.floorHeight) {
      const az = mapYToWorldZ(a.y), bz = mapYToWorldZ(b.y);
      const topH = backSec.floorHeight, botH = frontSec.floorHeight;
      skyVert(a.x, topH, az); skyVert(b.x, botH, bz); skyVert(b.x, topH, bz);
      skyVert(a.x, topH, az); skyVert(a.x, botH, az); skyVert(b.x, botH, bz);
    } else if (!skyFloorsBoth && frontSec.floorHeight < backSec.floorHeight && front.bottomTexture !== '-') {
      const t = wallTex.get(front.bottomTexture);
      if (t) {
        const worldTop = skyBothSides ? backSec.ceilingHeight : frontSec.ceilingHeight;
        const top = ld.flags & ML_DONTPEGBOTTOM ? worldTop : backSec.floorHeight;
        quad(front.bottomTexture, backSec.floorHeight, frontSec.floorHeight, top + front.rowOffset, SURF_WALL_LOWER);
      }
    }

    // Two-sided middle: grates and fences. Masked; the shader already discards
    // on zero coverage, so it needs no separate pass. Vanilla never tiles
    // two-sided midtextures vertically: rowOffset shifts the single span
    // [texTop - t.height, texTop], clamped within the opening [openBot, openTop].
    if (front.midTexture !== '-') {
      const t = wallTex.get(front.midTexture);
      if (t) {
        const openTop = Math.min(frontSec.ceilingHeight, backSec.ceilingHeight);
        const openBot = Math.max(frontSec.floorHeight, backSec.floorHeight);
        const texTop = (ld.flags & ML_DONTPEGBOTTOM ? openBot + t.height : openTop) + front.rowOffset;
        quad(front.midTexture, Math.min(openTop, texTop), Math.max(openBot, texTop - t.height),
             texTop, SURF_WALL_MIDDLE);
      }
    }
  }

  return {
    vertices: scratch.subarray(0, n) as Float32Array<ArrayBuffer>,
    count: n / F,
    skyVertices: skyScratch.subarray(0, sn) as Float32Array<ArrayBuffer>,
    skyCount: sn / 3,
    textures, skyLayer, anims, staticLights, christmas,
  };
}

export interface SyncSectorSource {
  floorHeight: number;
  ceilingHeight: number;
  floorPic: string;
  ceilingPic: string;
}

/**
 * Mirror live playsim sector heights (fixed_t -> floating map units, preserving
 * sub-unit motion on slow lifts/stairs) and dynamic floor/ceiling flat changes
 * back into the renderer's DoomMap. Returns true if any sector changed.
 */
export function syncMapSectors(
  simSectors: readonly SyncSectorSource[],
  mapSectors: DoomMap['sectors'],
): boolean {
  let changed = false;
  for (let i = 0; i < simSectors.length; i++) {
    const s = simSectors[i];
    const m = mapSectors[i];
    const fh = s.floorHeight / FRACUNIT;
    const ch = s.ceilingHeight / FRACUNIT;
    if (m.floorHeight !== fh || m.ceilingHeight !== ch || m.floorPic !== s.floorPic || m.ceilingPic !== s.ceilingPic) {
      m.floorHeight = fh;
      m.ceilingHeight = ch;
      m.floorPic = s.floorPic;
      m.ceilingPic = s.ceilingPic;
      changed = true;
    }
  }
  return changed;
}

/** Player 1 start (THINGS type 1). p_setup.c P_LoadThings. */
export function playerStart(wad: Wad, map: DoomMap): { x: number; y: number; angle: number } {
  const l = wad.lumpNum(wad.getNumForName(map.name) + 1); // ML_THINGS
  const v = new DataView(l.buffer, l.byteOffset, l.byteLength);
  for (let i = 0; i + 10 <= l.length; i += 10) {
    if (v.getInt16(i + 6, true) === 1) {
      return { x: v.getInt16(i, true), y: v.getInt16(i + 2, true), angle: v.getInt16(i + 4, true) };
    }
  }
  throw new Error(`${map.name}: no player 1 start`);
}
