// Extensible Render Pack registry and runtime controller.
//
// Unified Render Packs:
//   - "retro"                  ("Retro")                  — original 1993 WAD textures, classic shading
//   - "retro-upscale"          ("Retro Upscale")          — 4x AI-upscaled WebP textures, classic shading
//   - "retro-pbr"              ("Retro PBR")              — original WAD textures + PBR maps & realtime PBR
//   - "retro-upscaled-pbr"     ("Retro Upscaled PBR")     — 4x AI-upscaled textures + PBR maps & realtime PBR
//   - "christmas-retro"        ("Christmas Retro")        — holiday retro monsters + wall lights + snow (classic shading, no PBR)
//   - "christmas-upscaled"     ("Christmas Upscaled")     — holiday 4x monsters + wall lights + snow (classic shading, no PBR)
//   - "christmas-retro-pbr"    ("Christmas Retro PBR")    — holiday retro monsters + wall lights + snow + PBR
//   - "christmas-upscaled-pbr" ("Christmas Upscaled PBR") — holiday 4x monsters + wall lights + snow + PBR
//
// Future packs (e.g. a "Detailed Mesh Pack" that swaps in 3D wall/monster
// geometry while keeping DOOM's gameplay/physics 100% identical) register cleanly
// through `renderPackRegistry` using `GeometryPackConfig` and `activate`/`deactivate`.

import type { Renderer } from './renderer.js';
import { DEFAULT_MANIFEST_URL } from './upscaled.js';
import {
  DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
  DEFAULT_PBR_UPSCALED_MANIFEST_URL,
} from './pbr.js';
import {
  DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL,
  DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL,
  DEFAULT_CHRISTMAS_PBR_ORIGINAL_MANIFEST_URL,
  DEFAULT_CHRISTMAS_PBR_UPSCALED_MANIFEST_URL,
} from './christmas.js';
import { resolveWaterPbrForPackTransition } from './water-pbr.js';
import { RENDER_PACK_ID_PATTERN } from './preferences.js';

export const RETRO_PACK_ID = 'retro';
export const RETRO_UPSCALE_PACK_ID = 'retro-upscale';
export const RETRO_PBR_PACK_ID = 'retro-pbr';
export const RETRO_UPSCALED_PBR_PACK_ID = 'retro-upscaled-pbr';
export const CHRISTMAS_RETRO_PACK_ID = 'christmas-retro';
export const CHRISTMAS_UPSCALED_PACK_ID = 'christmas-upscaled';
export const CHRISTMAS_RETRO_PBR_PACK_ID = 'christmas-retro-pbr';
export const CHRISTMAS_UPSCALED_PBR_PACK_ID = 'christmas-upscaled-pbr';

export type RenderPackStatus = 'ready' | 'loading' | 'error';

/** Texture source configuration for a render pack. */
export interface TexturePackConfig {
  /** 'wad' = original indexed doom1.wad assets; 'upscaled' = high-res WebP pack. */
  readonly mode: 'wad' | 'upscaled';
  /** Relative path to the upscaled texture manifest JSON. */
  readonly manifestUrl?: string;
  /** Optional delta/overlay texture manifest JSON layered over base textures (e.g. holiday overrides). */
  readonly overlayManifestUrl?: string;
  /** Sample overlay/pack textures with nearest-neighbor filtering (crisp 1x retro pixels). */
  readonly nearestFilter?: boolean;
  /** Resolution multiplier relative to original WAD texels (1 = original, 4 = 4x). */
  readonly scale?: number;
}

/** Material / lighting pipeline configuration for a render pack. */
export interface MaterialPackConfig {
  /** 'classic' = DOOM COLORMAP/PLAYPAL shading; 'pbr' = realtime Cook-Torrance GGX PBR. */
  readonly mode: 'classic' | 'pbr';
  /** Relative path to the PBR map manifest JSON (normal/ORM/emissive). */
  readonly manifestUrl?: string;
  /** Optional delta/overlay PBR map manifest JSON layered over the base PBR pack. */
  readonly overlayManifestUrl?: string;
  readonly normalMaps?: boolean;
  readonly roughnessMaps?: boolean;
  readonly metallicMaps?: boolean;
  readonly aoMaps?: boolean;
  readonly emissiveMaps?: boolean;
  readonly dynamicLights?: boolean;
  /** Whether realtime liquid/water PBR activates automatically with this pack. */
  readonly liquidPbr?: boolean;
}

/** Optional holiday/seasonal visual theme configuration (purely visual; preserves playsim). */
export interface HolidayPackConfig {
  readonly theme: 'christmas';
  readonly wallLights?: boolean;
  readonly outdoorSnow?: boolean;
  readonly menuGreeting?: boolean;
  readonly retroStyle?: boolean;
}

/** Optional 3D geometry / mesh override extension point (leaves DOOM physics & gameplay unchanged). */
export interface GeometryPackConfig {
  /** 'classic' = WAD sector geometry & sprite billboards; 'mesh' = 3D mesh replacements. */
  readonly mode: 'classic' | 'mesh';
  /** Optional manifest mapping WAD wall/flat/sprite/weapon names to 3D mesh assets. */
  readonly manifestUrl?: string;
  readonly wallMeshes?: boolean;
  readonly flatMeshes?: boolean;
  readonly spriteMeshes?: boolean;
  readonly weaponMeshes?: boolean;
  /** Contract marker: geometry packs must never alter DOOM playsim/physics state. */
  readonly preserveVanillaPlaysim?: true;
}

/** Context passed to custom render-pack activate/deactivate hooks. */
export interface RenderPackActivationContext {
  readonly renderer: Renderer;
  readonly pack: RenderPack;
  readonly previousPack: RenderPack | null;
}

/** Declarative descriptor for an interchangeable visual render pack. */
export interface RenderPack {
  /** Stable kebab-case identifier used in ?pack=<id>, console commands, and API calls. */
  readonly id: string;
  /** Human-readable display name shown in the Render Pack selector UI. */
  readonly label: string;
  /** Short description shown in tooltips and console/API listings. */
  readonly description: string;
  /** Sort priority in the selector UI (lower appears first; default 100). */
  readonly order?: number;
  /** Selectable via ?pack=<id> or API, but omitted from the dropdown when true. */
  readonly hidden?: boolean;
  /** Texture asset layer configuration. */
  readonly textures?: TexturePackConfig;
  /** Material / PBR shading configuration. */
  readonly materials?: MaterialPackConfig;
  /** Future 3D mesh / geometry replacement configuration hook. */
  readonly geometry?: GeometryPackConfig;
  /** Optional seasonal/holiday theme effects (wall lights, snow, menu greeting). */
  readonly holiday?: HolidayPackConfig;
  /** Optional custom activation hook run after texture & material layer sync. Return false on failure. */
  readonly activate?: (ctx: RenderPackActivationContext) => Promise<boolean> | boolean;
  /** Optional cleanup hook run when switching away from this pack. */
  readonly deactivate?: (ctx: RenderPackActivationContext) => Promise<void> | void;
}

export interface RenderPackState {
  readonly activeId: string;
  readonly activePack: RenderPack;
  readonly pendingId: string | null;
  readonly status: RenderPackStatus;
  readonly error: string | null;
}

export type RenderPackListener = (state: RenderPackState) => void;

export interface RenderPackControl {
  readonly registry: RenderPackRegistry;
  readonly activeId: string;
  readonly activePack: RenderPack;
  readonly pendingId: string | null;
  readonly status: RenderPackStatus;
  readonly error: string | null;
  list(options?: { includeHidden?: boolean }): RenderPack[];
  select(idOrLabel: string, opts?: { waterPbrOverride?: boolean }): Promise<boolean>;
  cycle(): Promise<boolean>;
  onChange(listener: RenderPackListener): () => void;
}

/** Built-in baseline pack: original 1993 WAD textures and palette shading. */
export const RETRO_PACK: RenderPack = {
  id: RETRO_PACK_ID,
  label: 'Retro',
  description: 'Original indexed 1993 DOOM WAD textures and classic palette shading',
  order: 0,
  textures: { mode: 'wad', scale: 1 },
  materials: { mode: 'classic', liquidPbr: false },
  geometry: { mode: 'classic' },
};

/** Built-in pack: 4x AI-upscaled WebP textures with classic DOOM palette shading. */
export const RETRO_UPSCALE_PACK: RenderPack = {
  id: RETRO_UPSCALE_PACK_ID,
  label: 'Retro Upscale',
  description: '4x AI-upscaled WebP textures across all 901 WAD assets with classic shading',
  order: 10,
  textures: { mode: 'upscaled', manifestUrl: DEFAULT_MANIFEST_URL, scale: 4 },
  materials: { mode: 'classic', liquidPbr: false },
  geometry: { mode: 'classic' },
};

/** Built-in pack: original WAD textures + supplemental PBR maps & realtime GGX lighting. */
export const RETRO_PBR_PACK: RenderPack = {
  id: RETRO_PBR_PACK_ID,
  label: 'Retro PBR',
  description: 'Original DOOM textures with 1x normal/ORM/emissive maps and realtime Cook-Torrance PBR',
  order: 20,
  textures: { mode: 'wad', scale: 1 },
  materials: {
    mode: 'pbr',
    manifestUrl: DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
    normalMaps: true,
    roughnessMaps: true,
    metallicMaps: true,
    aoMaps: true,
    emissiveMaps: true,
    dynamicLights: true,
    liquidPbr: true,
  },
  geometry: { mode: 'classic' },
};

/** Built-in pack: 4x AI-upscaled textures + upscaled PBR maps & realtime GGX lighting. */
export const RETRO_UPSCALED_PBR_PACK: RenderPack = {
  id: RETRO_UPSCALED_PBR_PACK_ID,
  label: 'Retro Upscaled PBR',
  description: '4x AI-upscaled textures with high-res normal/ORM/emissive maps and realtime PBR lighting',
  order: 30,
  textures: { mode: 'upscaled', manifestUrl: DEFAULT_MANIFEST_URL, scale: 4 },
  materials: {
    mode: 'pbr',
    manifestUrl: DEFAULT_PBR_UPSCALED_MANIFEST_URL,
    normalMaps: true,
    roughnessMaps: true,
    metallicMaps: true,
    aoMaps: true,
    emissiveMaps: true,
    dynamicLights: true,
    liquidPbr: true,
  },
  geometry: { mode: 'classic' },
};

/** Built-in holiday pack: classic Retro with crisp 1x holiday monsters, wall lights, snow & menu greeting (no PBR). */
export const CHRISTMAS_RETRO_PACK: RenderPack = {
  id: CHRISTMAS_RETRO_PACK_ID,
  label: 'Christmas Retro',
  description: 'Holiday edition of Retro with festive 1x monsters, twinkling wall lights, outdoor snow & greeting banner (classic shading, no PBR)',
  order: 40,
  textures: {
    mode: 'wad',
    overlayManifestUrl: DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL,
    nearestFilter: true,
    scale: 1,
  },
  materials: { mode: 'classic', liquidPbr: false },
  geometry: { mode: 'classic' },
  holiday: {
    theme: 'christmas',
    wallLights: true,
    outdoorSnow: true,
    menuGreeting: true,
    retroStyle: true,
  },
};

/** Built-in holiday pack: Retro Upscale with 4x holiday monsters, wall lights, snow & menu greeting (no PBR). */
export const CHRISTMAS_UPSCALED_PACK: RenderPack = {
  id: CHRISTMAS_UPSCALED_PACK_ID,
  label: 'Christmas Upscaled',
  description: 'Holiday edition of Retro Upscale with 4x festive monsters, twinkling wall lights, outdoor snow & greeting banner (classic shading, no PBR)',
  order: 45,
  textures: {
    mode: 'upscaled',
    manifestUrl: DEFAULT_MANIFEST_URL,
    overlayManifestUrl: DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL,
    nearestFilter: false,
    scale: 4,
  },
  materials: { mode: 'classic', liquidPbr: false },
  geometry: { mode: 'classic' },
  holiday: {
    theme: 'christmas',
    wallLights: true,
    outdoorSnow: true,
    menuGreeting: true,
    retroStyle: false,
  },
};

/** Built-in holiday pack: forks Retro PBR with crisp 1x holiday monsters, wall lights, snow & menu greeting. */
export const CHRISTMAS_RETRO_PBR_PACK: RenderPack = {
  id: CHRISTMAS_RETRO_PBR_PACK_ID,
  label: 'Christmas Retro PBR',
  description: 'Holiday edition of Retro PBR with festive 1x monsters, twinkling wall lights, outdoor snow & greeting banner',
  order: 50,
  textures: {
    mode: 'wad',
    overlayManifestUrl: DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL,
    nearestFilter: true,
    scale: 1,
  },
  materials: {
    mode: 'pbr',
    manifestUrl: DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
    overlayManifestUrl: DEFAULT_CHRISTMAS_PBR_ORIGINAL_MANIFEST_URL,
    normalMaps: true,
    roughnessMaps: true,
    metallicMaps: true,
    aoMaps: true,
    emissiveMaps: true,
    dynamicLights: true,
    liquidPbr: true,
  },
  geometry: { mode: 'classic' },
  holiday: {
    theme: 'christmas',
    wallLights: true,
    outdoorSnow: true,
    menuGreeting: true,
    retroStyle: true,
  },
};

/** Built-in holiday pack: forks Retro Upscaled PBR with 4x holiday monsters, wall lights, snow & menu greeting. */
export const CHRISTMAS_UPSCALED_PBR_PACK: RenderPack = {
  id: CHRISTMAS_UPSCALED_PBR_PACK_ID,
  label: 'Christmas Upscaled PBR',
  description: 'Holiday edition of Retro Upscaled PBR with 4x festive monsters, twinkling wall lights, outdoor snow & greeting banner',
  order: 55,
  textures: {
    mode: 'upscaled',
    manifestUrl: DEFAULT_MANIFEST_URL,
    overlayManifestUrl: DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL,
    nearestFilter: false,
    scale: 4,
  },
  materials: {
    mode: 'pbr',
    manifestUrl: DEFAULT_PBR_UPSCALED_MANIFEST_URL,
    overlayManifestUrl: DEFAULT_CHRISTMAS_PBR_UPSCALED_MANIFEST_URL,
    normalMaps: true,
    roughnessMaps: true,
    metallicMaps: true,
    aoMaps: true,
    emissiveMaps: true,
    dynamicLights: true,
    liquidPbr: true,
  },
  geometry: { mode: 'classic' },
  holiday: {
    theme: 'christmas',
    wallLights: true,
    outdoorSnow: true,
    menuGreeting: true,
    retroStyle: false,
  },
};

export const DEFAULT_RENDER_PACKS: readonly RenderPack[] = [
  RETRO_PACK,
  RETRO_UPSCALE_PACK,
  RETRO_PBR_PACK,
  RETRO_UPSCALED_PBR_PACK,
  CHRISTMAS_RETRO_PACK,
  CHRISTMAS_UPSCALED_PACK,
  CHRISTMAS_RETRO_PBR_PACK,
  CHRISTMAS_UPSCALED_PBR_PACK,
];

/** Helper predicate for detecting whether a Render Pack enables the Christmas holiday theme. */
export function isChristmasRenderPack(pack: RenderPack | null | undefined): boolean {
  return pack?.holiday?.theme === 'christmas';
}

const VALID_PACK_ID = RENDER_PACK_ID_PATTERN;

interface RegisteredPack {
  pack: RenderPack;
  seq: number;
}

/** Ordered, observable registry of available Render Packs. */
export class RenderPackRegistry {
  private readonly entries = new Map<string, RegisteredPack>();
  private readonly listeners = new Set<(packs: RenderPack[]) => void>();
  private nextSeq = 0;

  constructor(initialPacks: readonly RenderPack[] = []) {
    for (const pack of initialPacks) this.register(pack);
  }

  register(pack: RenderPack): void {
    if (!pack || typeof pack.id !== 'string' || !VALID_PACK_ID.test(pack.id)) {
      throw new Error(`Invalid render pack id: ${JSON.stringify(pack?.id)}`);
    }
    if (typeof pack.label !== 'string' || !pack.label.trim()) {
      throw new Error(`Render pack "${pack.id}" must provide a non-empty label`);
    }
    const existing = this.entries.get(pack.id);
    this.entries.set(pack.id, { pack, seq: existing ? existing.seq : this.nextSeq++ });
    this.emit();
  }

  unregister(id: string): boolean {
    const removed = this.entries.delete(id);
    if (removed) this.emit();
    return removed;
  }

  get(id: string): RenderPack | undefined {
    return this.entries.get(id)?.pack;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Lookup by exact id (case-insensitive) or display label (case-insensitive). */
  find(idOrLabel: string): RenderPack | undefined {
    const needle = idOrLabel.trim().toLowerCase();
    if (!needle) return undefined;
    const exact = this.entries.get(needle);
    if (exact) return exact.pack;
    for (const { pack } of this.entries.values()) {
      if (pack.label.trim().toLowerCase() === needle) return pack;
    }
    return undefined;
  }

  list(options?: { includeHidden?: boolean }): RenderPack[] {
    const includeHidden = options?.includeHidden ?? false;
    return [...this.entries.values()]
      .filter(({ pack }) => includeHidden || !pack.hidden)
      .sort((a, b) => ((a.pack.order ?? 100) - (b.pack.order ?? 100)) || (a.seq - b.seq))
      .map(({ pack }) => pack);
  }

  /** Resolve the startup Render Pack id. Precedence: explicit `?pack=<id|label>`
   *  (or legacy `?hd=1` / `?upscaled=1`) > `savedId` (the persisted preference,
   *  honoured only when that id is registered in this build — an id from a
   *  newer/older build or an unregistered extension pack silently falls back) >
   *  `fallbackId` ("retro") > the first registered pack. Never throws. */
  resolveInitialPackId(
    search: string,
    fallbackId: string = RETRO_PACK_ID,
    savedId: string | null | undefined = null,
  ): string {
    const params = new URLSearchParams(search);
    const requested = params.get('pack');
    if (requested !== null) {
      const match = this.find(requested);
      if (match) return match.id;
    }
    const legacy = params.get('hd') ?? params.get('upscaled');
    if (legacy !== null && this.has(RETRO_UPSCALE_PACK_ID)) {
      const norm = legacy.trim().toLowerCase();
      if (norm === '' || norm === '1' || norm === 'true' || norm === 'on') {
        return RETRO_UPSCALE_PACK_ID;
      }
    }
    if (typeof savedId === 'string' && this.has(savedId)) return savedId;
    if (this.has(fallbackId)) return fallbackId;
    return this.list({ includeHidden: true })[0]?.id ?? fallbackId;
  }

  onChange(listener: (packs: RenderPack[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    const snapshot = this.list({ includeHidden: true });
    for (const fn of this.listeners) fn(snapshot);
  }
}

export function createDefaultRenderPackRegistry(): RenderPackRegistry {
  return new RenderPackRegistry(DEFAULT_RENDER_PACKS);
}

/** Shared default registry used by the game loop and UI. */
export const renderPackRegistry = createDefaultRenderPackRegistry();

/** Runtime controller bridging a RenderPackRegistry to a Renderer backend. */
export function createRenderPackController(
  renderer: Renderer,
  registry: RenderPackRegistry = renderPackRegistry,
): RenderPackControl {
  let activePack: RenderPack = registry.get(RETRO_PACK_ID) ?? registry.list({ includeHidden: true })[0] ?? RETRO_PACK;
  let pendingId: string | null = null;
  let status: RenderPackStatus = 'ready';
  let error: string | null = null;
  let selectSeq = 0;
  const listeners = new Set<RenderPackListener>();

  const snapshot = (): RenderPackState => ({
    activeId: activePack.id,
    activePack,
    pendingId,
    status,
    error,
  });

  const emit = (): void => {
    const state = snapshot();
    for (const fn of listeners) fn(state);
  };

  const packWantsLiquidPbr = (pack: RenderPack): boolean =>
    pack.materials?.liquidPbr ?? (pack.materials?.mode === 'pbr');

  const syncTextureLayer = (pack: RenderPack): Promise<boolean> => {
    const wantUpscaled = pack.textures?.mode === 'upscaled';
    const overlayUrl = pack.textures?.overlayManifestUrl;
    const wantAnyTexAtlas = wantUpscaled || Boolean(overlayUrl);
    if (!renderer.upscaled) return Promise.resolve(!wantUpscaled);
    if (renderer.upscaled.setConfig) {
      return renderer.upscaled.setConfig({
        enabled: wantAnyTexAtlas,
        manifestUrl: wantUpscaled ? (pack.textures?.manifestUrl ?? DEFAULT_MANIFEST_URL) : undefined,
        overlayManifestUrl: overlayUrl,
        nearestFilter: pack.textures?.nearestFilter ?? (pack.textures?.scale === 1),
      });
    }
    return renderer.upscaled.setEnabled(wantUpscaled);
  };

  const syncMaterialLayer = (pack: RenderPack): Promise<boolean> => {
    const wantPbr = pack.materials?.mode === 'pbr';
    if (!renderer.pbr) return Promise.resolve(!wantPbr);
    return renderer.pbr.setConfig({
      enabled: wantPbr,
      manifestUrl: pack.materials?.manifestUrl,
      overlayManifestUrl: pack.materials?.overlayManifestUrl,
    });
  };

  async function restorePreviousLayers(prev: RenderPack, prevWaterPbr: boolean): Promise<void> {
    if (renderer.upscaled) {
      await syncTextureLayer(prev);
    }
    if (renderer.pbr) {
      await syncMaterialLayer(prev);
    }
    renderer.postProcess?.setWaterPbrEnabled(prevWaterPbr);
  }

  async function select(idOrLabel: string, opts?: { waterPbrOverride?: boolean }): Promise<boolean> {
    const target = registry.find(idOrLabel);
    if (!target) return false;

    const seq = ++selectSeq;
    const prev = activePack;
    const prevWaterPbr = renderer.postProcess?.isWaterPbrEnabled() ?? false;
    const wantUpscaled = target.textures?.mode === 'upscaled';
    const wantOverlay = Boolean(target.textures?.overlayManifestUrl && renderer.upscaled?.setConfig);
    const wantPbr = target.materials?.mode === 'pbr';

    if (wantUpscaled && !renderer.upscaled) {
      pendingId = null;
      status = 'error';
      error = `Render pack "${target.label}" is unavailable on this backend`;
      emit();
      return false;
    }
    if (wantPbr && !renderer.pbr) {
      pendingId = null;
      status = 'error';
      error = `Realtime PBR is unavailable on this backend`;
      emit();
      return false;
    }

    if (target.id === prev.id && status === 'ready' && !pendingId) {
      if (renderer.postProcess && opts?.waterPbrOverride !== undefined) {
        renderer.postProcess.setWaterPbrEnabled(opts.waterPbrOverride);
      }
      return true;
    }

    pendingId = target.id;
    status = 'loading';
    error = null;
    emit();

    // 1. Deactivate previous custom pack hook if changing packs
    if (prev.id !== target.id && prev.deactivate) {
      try {
        await prev.deactivate({ renderer, pack: prev, previousPack: prev });
      } catch (err) {
        console.warn(`[render-pack] deactivate("${prev.id}") failed:`, err);
      }
      if (seq !== selectSeq) return false;
    }

    // 2. Synchronize texture layer (WAD vs upscaled/overlay atlas) & material layer (classic vs PBR)
    const texPromise = syncTextureLayer(target);
    const pbrPromise = syncMaterialLayer(target);

    const [texOk, pbrOk] = await Promise.all([texPromise, pbrPromise]);
    if (seq !== selectSeq) return false;

    if (((wantUpscaled || wantOverlay) && !texOk) || (wantPbr && !pbrOk)) {
      await restorePreviousLayers(prev, prevWaterPbr);
      if (seq !== selectSeq) return false;
      pendingId = null;
      status = 'error';
      error = (wantUpscaled || wantOverlay) && !texOk
        ? `Failed to load texture assets for "${target.label}"`
        : `Failed to load PBR maps for "${target.label}"`;
      emit();
      return false;
    }

    // 3. Run optional custom activation hook (future 3D mesh packs, etc.)
    if (target.activate) {
      let ok = false;
      try {
        ok = Boolean(await target.activate({ renderer, pack: target, previousPack: prev }));
      } catch (err) {
        console.warn(`[render-pack] activate("${target.id}") failed:`, err);
        ok = false;
      }
      if (seq !== selectSeq) {
        if (ok && target.deactivate) {
          try { await target.deactivate({ renderer, pack: target, previousPack: prev }); } catch { /* ignore */ }
        }
        return false;
      }
      if (!ok) {
        await restorePreviousLayers(prev, prevWaterPbr);
        if (seq !== selectSeq) return false;
        pendingId = null;
        status = 'error';
        error = `Failed to activate render pack "${target.label}"`;
        emit();
        return false;
      }
    }

    // 4. Synchronize Water/Liquid Realtime PBR cleanly with the selected Render Pack.
    if (renderer.postProcess) {
      const nextWaterPbr = opts?.waterPbrOverride !== undefined
        ? opts.waterPbrOverride
        : resolveWaterPbrForPackTransition(
            packWantsLiquidPbr(prev),
            packWantsLiquidPbr(target),
            renderer.postProcess.isWaterPbrEnabled(),
          );
      renderer.postProcess.setWaterPbrEnabled(nextWaterPbr);
    }

    activePack = target;
    pendingId = null;
    status = 'ready';
    error = null;
    emit();
    return true;
  }

  async function cycle(): Promise<boolean> {
    const visible = registry.list();
    if (visible.length === 0) return false;
    const idx = visible.findIndex((p) => p.id === activePack.id);
    const next = visible[(idx + 1) % visible.length];
    return select(next.id);
  }

  return {
    registry,
    get activeId() { return activePack.id; },
    get activePack() { return activePack; },
    get pendingId() { return pendingId; },
    get status() { return status; },
    get error() { return error; },
    list: (options) => registry.list(options),
    select,
    cycle,
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
