// Bring-Your-Own-WAD persistence (IndexedDB) and startup WAD loader.
//
// Commercial IWADs like The Ultimate DOOM (DOOM.WAD, ~12.4 MB) and open-source
// replacements like Freedoom: Phase 1 (freedoom1.wad, ~28.8 MB) far exceed
// localStorage's ~5 MB quota, so user-provided IWAD/PWAD ArrayBuffers live in
// IndexedDB while bundled doom1.wad (Shareware v1.9) remains the default.
//
// Security & resilience:
//   - Every uploaded buffer is validated (size <= 128 MB, IWAD/PWAD header,
//     directory & lump bounds, required Doom 1 core lumps) BEFORE persisting.
//   - Filenames are stripped of any directory components and control characters.
//   - Corrupt IndexedDB entries auto-clear and fall back to bundled doom1.wad.
//   - Storage is injectable so unit tests run deterministically under Node.

import {
  Wad,
  availableEpisodes,
  inspectWad,
  readWadHeader,
  validatePlayableWad,
  type WadInfo,
  type WadMagic,
} from './wad.js';
import { COLORMAP_ROWS, PALETTE_COUNT } from './palette.js';
import { loadTextureHeights, loadTextures } from './textures.js';
import { initSpriteDefs } from './sprites.js';
import { loadMap } from './map.js';

export const WAD_DB_NAME = 'webgpu-doom:wads:v1';
export const WAD_STORE_NAME = 'wads';
export const ACTIVE_IWAD_KEY = 'active-iwad';
export const ACTIVE_PWADS_KEY = 'active-pwads';
export const DEFAULT_WAD_URL = './doom1.wad';
export const DEFAULT_WAD_FILENAME = 'doom1.wad';
export const MAX_STORED_PWADS = 8;

export interface StoredWadFile {
  readonly version: 1;
  readonly fileName: string;
  readonly data: ArrayBuffer;
  readonly byteLength: number;
  readonly savedAt: number;
}

interface StoredPwadRecord {
  readonly version: 1;
  readonly files: readonly StoredWadFile[];
}

export interface WadStore {
  getIwad(): Promise<StoredWadFile | null>;
  saveIwad(file: StoredWadFile): Promise<boolean>;
  deleteIwad(): Promise<boolean>;
  getPwads(): Promise<StoredWadFile[]>;
  savePwads(files: readonly StoredWadFile[]): Promise<boolean>;
  clear(): Promise<boolean>;
}

export interface LoadedWad {
  readonly wad: Wad;
  readonly info: WadInfo;
  readonly persisted: boolean;
  readonly warning?: string;
}

export type WadApplyResult =
  | { readonly ok: true; readonly info: WadInfo; readonly magic: WadMagic; readonly persisted: boolean }
  | { readonly ok: false; readonly error: string };

/** Strip path segments and control characters from an untrusted uploaded filename. */
export function sanitizeWadFileName(raw: string | null | undefined, fallback = 'custom.wad'): string {
  if (typeof raw !== 'string') return fallback;
  // Split on both POSIX and Windows separators to strip any traversal/directory prefix.
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 96);
}

/** Human-readable byte size formatting for UI status cards. */
export function formatWadSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

function isStoredWadFile(raw: unknown): raw is StoredWadFile {
  if (!raw || typeof raw !== 'object') return false;
  const o = raw as Record<string, unknown>;
  if (o.version !== 1 || typeof o.fileName !== 'string' || typeof o.byteLength !== 'number') return false;
  return o.data instanceof ArrayBuffer || ArrayBuffer.isView(o.data);
}

function normalizeStoredFile(raw: unknown): StoredWadFile | null {
  if (!isStoredWadFile(raw)) return null;
  const o = raw as Omit<StoredWadFile, 'data'> & { data: ArrayBuffer | ArrayBufferView };
  const data = o.data instanceof ArrayBuffer
    ? o.data
    : o.data.buffer.slice(o.data.byteOffset, o.data.byteOffset + o.data.byteLength) as ArrayBuffer;
  return {
    version: 1,
    fileName: sanitizeWadFileName(o.fileName),
    data,
    byteLength: data.byteLength,
    savedAt: typeof o.savedAt === 'number' && Number.isFinite(o.savedAt) ? o.savedAt : 0,
  };
}

function getDefaultIndexedDB(): IDBFactory | null {
  try {
    const g = globalThis as { document?: unknown; indexedDB?: unknown };
    if (typeof g.document === 'undefined') return null;
    const idb = g.indexedDB as IDBFactory | undefined;
    return idb && typeof idb.open === 'function' ? idb : null;
  } catch {
    return null;
  }
}

/** IndexedDB-backed WAD store that never throws into the caller. */
export function createIndexedDbWadStore(idb: IDBFactory | null = getDefaultIndexedDB()): WadStore {
  let dbPromise: Promise<IDBDatabase | null> | null = null;

  const openDb = (): Promise<IDBDatabase | null> => {
    if (!idb) return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = idb.open(WAD_DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(WAD_STORE_NAME)) {
              db.createObjectStore(WAD_STORE_NAME);
            }
          };
          req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
              db.close();
              dbPromise = null;
            };
            db.onclose = () => {
              dbPromise = null;
            };
            resolve(db);
          };
          req.onerror = () => {
            dbPromise = null;
            resolve(null);
          };
          req.onblocked = () => {
            dbPromise = null;
            resolve(null);
          };
        } catch {
          dbPromise = null;
          resolve(null);
        }
      });
    }
    return dbPromise;
  };

  const idbGet = async (key: string): Promise<unknown> => {
    const db = await openDb();
    if (!db) return null;
    return new Promise<unknown>((resolve) => {
      try {
        const tx = db.transaction(WAD_STORE_NAME, 'readonly');
        const req = tx.objectStore(WAD_STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  };

  const idbPut = async (key: string, value: unknown): Promise<boolean> => {
    const db = await openDb();
    if (!db) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(WAD_STORE_NAME, 'readwrite');
        tx.objectStore(WAD_STORE_NAME).put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  };

  const idbDelete = async (key: string): Promise<boolean> => {
    const db = await openDb();
    if (!db) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(WAD_STORE_NAME, 'readwrite');
        tx.objectStore(WAD_STORE_NAME).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  };

  const idbClear = async (): Promise<boolean> => {
    const db = await openDb();
    if (!db) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(WAD_STORE_NAME, 'readwrite');
        tx.objectStore(WAD_STORE_NAME).clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  };

  return {
    async getIwad(): Promise<StoredWadFile | null> {
      return normalizeStoredFile(await idbGet(ACTIVE_IWAD_KEY));
    },
    saveIwad(file: StoredWadFile): Promise<boolean> {
      return idbPut(ACTIVE_IWAD_KEY, file);
    },
    deleteIwad(): Promise<boolean> {
      return idbDelete(ACTIVE_IWAD_KEY);
    },
    async getPwads(): Promise<StoredWadFile[]> {
      const raw = await idbGet(ACTIVE_PWADS_KEY);
      if (!raw || typeof raw !== 'object') return [];
      const rec = raw as Partial<StoredPwadRecord>;
      if (rec.version !== 1 || !Array.isArray(rec.files)) return [];
      const out: StoredWadFile[] = [];
      for (const item of rec.files) {
        const norm = normalizeStoredFile(item);
        if (norm) out.push(norm);
        if (out.length >= MAX_STORED_PWADS) break;
      }
      return out;
    },
    savePwads(files: readonly StoredWadFile[]): Promise<boolean> {
      if (files.length === 0) return idbDelete(ACTIVE_PWADS_KEY);
      const record: StoredPwadRecord = { version: 1, files: files.slice(0, MAX_STORED_PWADS) };
      return idbPut(ACTIVE_PWADS_KEY, record);
    },
    clear(): Promise<boolean> {
      return idbClear();
    },
  };
}

/** Deterministic in-memory WadStore for Node unit tests. */
export function createMemoryWadStore(opts: { failWrites?: boolean } = {}): WadStore & {
  iwad: StoredWadFile | null;
  pwads: StoredWadFile[];
} {
  let iwad: StoredWadFile | null = null;
  let pwads: StoredWadFile[] = [];
  const failWrites = Boolean(opts.failWrites);

  return {
    get iwad() { return iwad; },
    set iwad(v) { iwad = v; },
    get pwads() { return pwads; },
    set pwads(v) { pwads = v; },
    async getIwad() { return iwad; },
    async saveIwad(file) {
      if (failWrites) return false;
      iwad = { ...file, data: file.data.slice(0) };
      return true;
    },
    async deleteIwad() {
      if (failWrites) return false;
      iwad = null;
      return true;
    },
    async getPwads() { return pwads.map((p) => ({ ...p, data: p.data.slice(0) })); },
    async savePwads(files) {
      if (failWrites) return false;
      pwads = files.slice(0, MAX_STORED_PWADS).map((p) => ({ ...p, data: p.data.slice(0) }));
      return true;
    },
    async clear() {
      if (failWrites) return false;
      iwad = null;
      pwads = [];
      return true;
    },
  };
}

async function fetchDefaultWadBuffer(
  defaultUrl: string,
  fetchImpl: typeof fetch,
): Promise<ArrayBuffer> {
  const res = await fetchImpl(defaultUrl);
  if (!res.ok) throw new Error(`${defaultUrl}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

/** True when a query string carries the `?wad=shareware` recovery bypass. */
export function isSharewareBypass(search: string): boolean {
  return new URLSearchParams(search).get('wad')?.trim().toLowerCase() === 'shareware';
}

/**
 * The URL to reload after the stored WAD changes: `href` minus the
 * `?wad=shareware` bypass, which would otherwise make startup ignore the WAD
 * the player just loaded. Returns null when there is nothing to strip.
 */
export function urlWithoutSharewareBypass(href: string): string | null {
  const url = new URL(href);
  if (!isSharewareBypass(url.search)) return null;
  url.searchParams.delete('wad');
  return url.href;
}

/**
 * Decode the payloads startup depends on (palette, colormap, wall textures,
 * sprites, the starting map) so a WAD that passes the lump-name checks but
 * would throw during renderer/game setup is rejected before it is persisted,
 * and cleared if it is already stored. Name-only validation can't catch e.g.
 * an empty PNAMES override, which would otherwise brick every reload.
 */
export function validateWadPayloads(wad: Wad): { ok: true } | { ok: false; reason: string } {
  const step = (what: string, fn: () => void): string | null => {
    try {
      fn();
      return null;
    } catch (err) {
      return `${what}: ${err instanceof Error ? err.message : String(err)}`;
    }
  };
  const failure =
    step('PLAYPAL', () => {
      const n = wad.lump('PLAYPAL').byteLength;
      if (n < PALETTE_COUNT * 256 * 3) throw new Error(`too small (${n} bytes)`);
    }) ??
    step('COLORMAP', () => {
      const n = wad.lump('COLORMAP').byteLength;
      if (n < COLORMAP_ROWS * 256) throw new Error(`too small (${n} bytes)`);
    }) ??
    step('wall textures', () => {
      loadTextures(wad);
      loadTextureHeights(wad);
    }) ??
    step('sprites', () => {
      initSpriteDefs(wad);
    }) ??
    (() => {
      const startMap = `E${availableEpisodes(wad)[0] ?? 1}M1`;
      return step(startMap, () => {
        const map = loadMap(wad, startMap);
        if (map.sectors.length === 0 || map.lineDefs.length === 0) throw new Error('map has no geometry');
      });
    })();
  return failure ? { ok: false, reason: `WAD data is corrupt (${failure}).` } : { ok: true };
}

/** validatePlayableWad (lump names / episodes) plus validateWadPayloads (decoding). */
function validateWadForStartup(wad: Wad): { ok: true } | { ok: false; reason: string } {
  const check = validatePlayableWad(wad);
  if (!check.ok) return check;
  return validateWadPayloads(wad);
}

export interface LoadInitialWadOptions {
  defaultUrl?: string;
  store?: WadStore;
  fetchImpl?: typeof fetch;
  /** Optional URL query string (defaults to location.search in browsers). */
  search?: string;
}

/**
 * Load the active WAD on startup across all 4 entry pages:
 *   1. `?wad=shareware` bypasses IndexedDB for quick recovery without deleting stored data.
 *   2. Otherwise loads any stored custom IWAD (plus optional PWAD overlays) from IndexedDB.
 *   3. Falls back cleanly to bundled `./doom1.wad` (clearing corrupt records if needed).
 */
export async function loadInitialWad(opts: LoadInitialWadOptions = {}): Promise<LoadedWad> {
  const defaultUrl = opts.defaultUrl ?? DEFAULT_WAD_URL;
  const store = opts.store ?? createIndexedDbWadStore();
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const search = opts.search ?? (typeof location !== 'undefined' ? location.search : '');

  const forceShareware = isSharewareBypass(search);

  let savedIwad: StoredWadFile | null = null;
  let savedPwads: StoredWadFile[] = [];
  if (!forceShareware) {
    try {
      [savedIwad, savedPwads] = await Promise.all([store.getIwad(), store.getPwads()]);
    } catch {
      savedIwad = null;
      savedPwads = [];
    }
  }

  let warning: string | undefined;

  // 1. Custom stored IWAD (+ optional PWADs)
  if (savedIwad) {
    try {
      const wad = Wad.compose(savedIwad.data, savedPwads.map((p) => p.data));
      const check = validateWadForStartup(wad);
      if (check.ok) {
        const info = inspectWad(wad, {
          source: 'custom',
          fileName: savedIwad.fileName,
          pwadNames: savedPwads.map((p) => p.fileName),
        });
        return { wad, info, persisted: true };
      }
      // Stored WAD failed validation — clear it so startup cannot enter a crash loop.
      await store.clear();
      warning = `Stored WAD "${savedIwad.fileName}" was invalid (${check.reason}); reset to bundled doom1.wad.`;
    } catch {
      await store.clear();
      warning = `Stored WAD "${savedIwad.fileName}" could not be read; reset to bundled doom1.wad.`;
    }
  }

  // 2. Default bundled shareware doom1.wad (+ optional stored PWADs)
  const defaultBuf = await fetchDefaultWadBuffer(defaultUrl, fetchImpl);
  if (!forceShareware && savedPwads.length > 0 && !warning) {
    try {
      const wad = Wad.compose(defaultBuf, savedPwads.map((p) => p.data));
      const check = validateWadForStartup(wad);
      if (check.ok) {
        const info = inspectWad(wad, {
          source: 'bundled',
          fileName: DEFAULT_WAD_FILENAME,
          pwadNames: savedPwads.map((p) => p.fileName),
        });
        return { wad, info, persisted: true };
      }
      await store.savePwads([]);
      warning = `Stored PWAD overlay was invalid (${check.reason}); reset to bundled doom1.wad.`;
    } catch {
      await store.savePwads([]);
      warning = 'Stored PWAD overlay could not be read; reset to bundled doom1.wad.';
    }
  }

  const wad = new Wad(defaultBuf);
  const info = inspectWad(wad, { source: 'bundled', fileName: DEFAULT_WAD_FILENAME });
  return warning ? { wad, info, persisted: false, warning } : { wad, info, persisted: false };
}

export interface StoreUserWadOptions {
  store?: WadStore;
  defaultUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Validate and persist a user-selected/dropped IWAD or PWAD into IndexedDB.
 *   - IWAD: validates full Doom 1 playability, replaces active IWAD, clears old PWADs.
 *   - PWAD: validates lump bounds and composability over the active IWAD, appends/replaces by name.
 * Never mutates IndexedDB when validation fails.
 */
export async function storeUserWadBuffer(
  buffer: ArrayBuffer,
  rawFileName: string,
  opts: StoreUserWadOptions = {},
): Promise<WadApplyResult> {
  const store = opts.store ?? createIndexedDbWadStore();
  const defaultUrl = opts.defaultUrl ?? DEFAULT_WAD_URL;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const fileName = sanitizeWadFileName(rawFileName);

  let magic: WadMagic;
  try {
    magic = readWadHeader(buffer).magic;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid WAD file.' };
  }

  if (magic === 'IWAD') {
    let wad: Wad;
    try {
      wad = new Wad(buffer);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Corrupt IWAD file.' };
    }
    const check = validateWadForStartup(wad);
    if (!check.ok) return { ok: false, error: check.reason };

    const record: StoredWadFile = {
      version: 1,
      fileName,
      data: buffer,
      byteLength: buffer.byteLength,
      savedAt: Date.now(),
    };
    const saved = await store.saveIwad(record);
    if (!saved) {
      return {
        ok: false,
        error: 'Could not save WAD to browser storage (IndexedDB unavailable or storage quota exceeded).',
      };
    }
    await store.savePwads([]);
    const info = inspectWad(wad, { source: 'custom', fileName });
    return { ok: true, info, magic: 'IWAD', persisted: true };
  }

  // PWAD overlay
  try {
    new Wad(buffer); // verify every lump offset/size inside the PWAD
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Corrupt PWAD file.' };
  }

  const savedIwad = await store.getIwad();
  let baseBuf: ArrayBuffer;
  let baseName: string;
  let source: 'bundled' | 'custom';
  if (savedIwad) {
    baseBuf = savedIwad.data;
    baseName = savedIwad.fileName;
    source = 'custom';
  } else {
    try {
      baseBuf = await fetchDefaultWadBuffer(defaultUrl, fetchImpl);
      baseName = DEFAULT_WAD_FILENAME;
      source = 'bundled';
    } catch {
      return { ok: false, error: 'Failed to read base IWAD while validating PWAD.' };
    }
  }

  const existingPwads = await store.getPwads();
  const nextPwads = existingPwads.filter((p) => p.fileName.toLowerCase() !== fileName.toLowerCase());
  nextPwads.push({
    version: 1,
    fileName,
    data: buffer,
    byteLength: buffer.byteLength,
    savedAt: Date.now(),
  });
  if (nextPwads.length > MAX_STORED_PWADS) {
    nextPwads.splice(0, nextPwads.length - MAX_STORED_PWADS);
  }

  let composed: Wad;
  try {
    composed = Wad.compose(baseBuf, nextPwads.map((p) => p.data));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to apply PWAD.' };
  }
  const check = validateWadForStartup(composed);
  if (!check.ok) return { ok: false, error: check.reason };

  const saved = await store.savePwads(nextPwads);
  if (!saved) {
    return {
      ok: false,
      error: 'Could not save PWAD to browser storage (IndexedDB unavailable or storage quota exceeded).',
    };
  }
  const info = inspectWad(composed, {
    source,
    fileName: baseName,
    pwadNames: nextPwads.map((p) => p.fileName),
  });
  return { ok: true, info, magic: 'PWAD', persisted: true };
}

/** Clear custom IWAD and all PWAD overlays, returning to bundled doom1.wad on reload. */
export async function resetToSharewareWad(store: WadStore = createIndexedDbWadStore()): Promise<boolean> {
  return store.clear();
}

/** Clear only PWAD overlays while keeping the active IWAD intact. */
export async function clearStoredPwads(store: WadStore = createIndexedDbWadStore()): Promise<boolean> {
  return store.savePwads([]);
}
