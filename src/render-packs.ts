// Extensible Render Pack registry and runtime controller.
//
// Round 1 ships two texture-focused render packs:
//   - "retro"         ("Retro")         — original indexed 1993 doom1.wad assets
//   - "retro-upscale" ("Retro Upscale") — 4x AI-upscaled PBR-material-informed WebP pack
//
// Future cards and mods can register additional packs directly into
// `renderPackRegistry` (e.g. "Retro PBR", "Retro Upscaled PBR", or a
// "Detailed Mesh Pack" that swaps in 3D wall/monster geometry) while keeping
// DOOM's gameplay, simulation, physics, and UI selector identical.

import type { Renderer } from './renderer.js';
import { DEFAULT_MANIFEST_URL } from './upscaled.js';

export const RETRO_PACK_ID = 'retro';
export const RETRO_UPSCALE_PACK_ID = 'retro-upscale';

export type RenderPackStatus = 'ready' | 'loading' | 'error';

/** Texture source configuration for a render pack. */
export interface TexturePackConfig {
  /** 'wad' = original indexed doom1.wad assets; 'upscaled' = high-res WebP pack. */
  readonly mode: 'wad' | 'upscaled';
  /** Relative path to the upscaled texture manifest JSON. */
  readonly manifestUrl?: string;
  /** Resolution multiplier relative to original WAD texels (1 = original, 4 = 4x). */
  readonly scale?: number;
}

/** Optional material / lighting pipeline extension point (e.g. future Realtime PBR packs). */
export interface MaterialPackConfig {
  /** 'classic' = DOOM COLORMAP/PLAYPAL shading; 'pbr' = realtime PBR lighting & maps. */
  readonly mode: 'classic' | 'pbr';
  /** Optional manifest describing normal / roughness / metallic / emissive maps. */
  readonly manifestUrl?: string;
  readonly normalMaps?: boolean;
  readonly roughnessMaps?: boolean;
  readonly metallicMaps?: boolean;
  readonly emissiveMaps?: boolean;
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
  /** Future material / PBR shading configuration hook. */
  readonly materials?: MaterialPackConfig;
  /** Future 3D mesh / geometry replacement configuration hook. */
  readonly geometry?: GeometryPackConfig;
  /** Optional custom activation hook run after texture layer sync. Return false on failure. */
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
  select(idOrLabel: string): Promise<boolean>;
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
  materials: { mode: 'classic' },
  geometry: { mode: 'classic' },
};

/** Built-in Round 1 pack: 4x AI-upscaled WebP textures for all 901 WAD assets. */
export const RETRO_UPSCALE_PACK: RenderPack = {
  id: RETRO_UPSCALE_PACK_ID,
  label: 'Retro Upscale',
  description: '4x AI-upscaled PBR-material-informed WebP textures across all 901 WAD assets',
  order: 10,
  textures: { mode: 'upscaled', manifestUrl: DEFAULT_MANIFEST_URL, scale: 4 },
  materials: { mode: 'classic' },
  geometry: { mode: 'classic' },
};

export const DEFAULT_RENDER_PACKS: readonly RenderPack[] = [
  RETRO_PACK,
  RETRO_UPSCALE_PACK,
];

const VALID_PACK_ID = /^[a-z0-9][a-z0-9_-]*$/;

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

  /** Resolve startup render pack ID from URL query string (?pack=<id>, with legacy ?hd=1 fallback). */
  resolveInitialPackId(search: string, fallbackId: string = RETRO_PACK_ID): string {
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

/** Shared default registry used by the game loop and UI; follow-up cards register
 *  additional packs (e.g. Retro PBR, Retro Upscaled PBR, Detailed Mesh Pack) here. */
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

  async function select(idOrLabel: string): Promise<boolean> {
    const target = registry.find(idOrLabel);
    if (!target) return false;

    const seq = ++selectSeq;
    const prev = activePack;
    const wantUpscaled = target.textures?.mode === 'upscaled';

    if (wantUpscaled && !renderer.upscaled) {
      pendingId = null;
      status = 'error';
      error = `Render pack "${target.label}" is unavailable on this backend`;
      emit();
      return false;
    }

    if (target.id === prev.id && status === 'ready' && !pendingId) {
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

    // 2. Synchronize texture layer (WAD vs upscaled atlas)
    if (renderer.upscaled) {
      const texOk = await renderer.upscaled.setEnabled(wantUpscaled);
      if (seq !== selectSeq) return false;
      if (wantUpscaled && !texOk) {
        pendingId = null;
        status = 'error';
        error = `Failed to load texture assets for "${target.label}"`;
        emit();
        return false;
      }
    }

    // 3. Run optional custom activation hook (PBR shaders, 3D mesh packs, etc.)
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
        // Roll back texture mode if previous pack did not use upscaled textures
        if (wantUpscaled && prev.textures?.mode !== 'upscaled' && renderer.upscaled) {
          await renderer.upscaled.setEnabled(false);
          if (seq !== selectSeq) return false;
        }
        pendingId = null;
        status = 'error';
        error = `Failed to activate render pack "${target.label}"`;
        emit();
        return false;
      }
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
