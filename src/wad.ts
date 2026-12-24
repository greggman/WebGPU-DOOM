// Ported from linuxdoom-1.10/w_wad.c
//
// Vanilla mmaps the file and hands out pointers into it. We keep each WAD as
// an ArrayBuffer and hand out subarray views — no copy per lump, and the views
// stay valid for the life of the WAD. Supports both a single IWAD and optional
// PWAD overlays stacked on top (last lump wins, matching W_CheckNumForName).

export type WadMagic = 'IWAD' | 'PWAD';

/** Maximum accepted WAD file size (128 MB) to guard browser memory on untrusted uploads. */
export const MAX_WAD_BYTES = 128 * 1024 * 1024;
const MAX_WAD_LUMPS = 65536;

export interface Lump {
  name: string;
  pos: number;
  size: number;
  /** Index into Wad's backing buffer list (0 = base IWAD, 1+ = overlaid PWADs). */
  sourceIndex: number;
}

/** Validate raw WAD header magic and size before full directory parsing. */
export function readWadHeader(buffer: ArrayBuffer): { magic: WadMagic; numLumps: number; dirOfs: number } {
  if (!(buffer instanceof ArrayBuffer)) {
    throw new Error('WAD data must be an ArrayBuffer');
  }
  if (buffer.byteLength < 12) {
    throw new Error(`WAD file is too small (${buffer.byteLength} bytes)`);
  }
  if (buffer.byteLength > MAX_WAD_BYTES) {
    throw new Error(`WAD file exceeds ${(MAX_WAD_BYTES / (1024 * 1024)) | 0} MB limit`);
  }
  const bytes = new Uint8Array(buffer);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'IWAD' && magic !== 'PWAD') {
    throw new Error(`not a WAD (expected IWAD or PWAD header, got "${magic.replace(/[^\x20-\x7e]/g, '?')}")`);
  }
  const view = new DataView(buffer);
  const numLumps = view.getInt32(4, true);
  const dirOfs = view.getInt32(8, true);
  if (numLumps < 0 || numLumps > MAX_WAD_LUMPS) {
    throw new Error(`invalid WAD lump count (${numLumps})`);
  }
  if (dirOfs < 12 || dirOfs + numLumps * 16 > buffer.byteLength) {
    throw new Error(`invalid WAD directory offset (${dirOfs} for ${numLumps} lumps in ${buffer.byteLength} bytes)`);
  }
  return { magic, numLumps, dirOfs };
}

export class Wad {
  readonly magic: WadMagic;
  readonly byteLength: number;
  readonly lumps: Lump[] = [];
  // Uint8Array<ArrayBuffer>, not the default Uint8Array<ArrayBufferLike>:
  // queue.writeTexture rejects a possibly-shared buffer, and subarray()
  // propagates whichever we pick here.
  private readonly sources: Uint8Array<ArrayBuffer>[] = [];
  private readonly index = new Map<string, number>();

  constructor(buffer: ArrayBuffer, pwadBuffers: readonly ArrayBuffer[] = []) {
    const hdr = readWadHeader(buffer);
    this.magic = hdr.magic;
    let totalBytes = buffer.byteLength;
    this.appendBuffer(buffer, hdr);

    for (const pwad of pwadBuffers) {
      const phdr = readWadHeader(pwad);
      totalBytes += pwad.byteLength;
      if (totalBytes > MAX_WAD_BYTES) {
        throw new Error(`combined WAD size exceeds ${(MAX_WAD_BYTES / (1024 * 1024)) | 0} MB limit`);
      }
      this.appendBuffer(pwad, phdr);
    }
    this.byteLength = totalBytes;
  }

  /** Compose a base IWAD with zero or more PWAD overlays (last lump wins). */
  static compose(iwadBuffer: ArrayBuffer, pwadBuffers: readonly ArrayBuffer[] = []): Wad {
    return new Wad(iwadBuffer, pwadBuffers);
  }

  private appendBuffer(
    buffer: ArrayBuffer,
    hdr: { magic: WadMagic; numLumps: number; dirOfs: number },
  ): void {
    const sourceIndex = this.sources.length;
    const bytes = new Uint8Array(buffer);
    this.sources.push(bytes);
    const view = new DataView(buffer);

    for (let i = 0; i < hdr.numLumps; i++) {
      const e = hdr.dirOfs + i * 16;
      const pos = view.getInt32(e, true);
      const size = view.getInt32(e + 4, true);
      if (size < 0 || (size > 0 && (pos < 0 || pos + size > buffer.byteLength))) {
        throw new Error(`WAD lump #${i} out of bounds (pos=${pos}, size=${size}, file=${buffer.byteLength})`);
      }
      // Lump names are 8 bytes, NUL-padded, and case-insensitive in vanilla.
      let name = '';
      for (let c = 0; c < 8; c++) {
        const ch = bytes[e + 8 + c];
        if (ch === 0) break;
        name += String.fromCharCode(ch);
      }
      name = name.toUpperCase();
      const lumpIndex = this.lumps.length;
      this.lumps.push({ name, pos, size, sourceIndex });
      // Later lumps override earlier ones (w_wad.c: W_CheckNumForName scans
      // backwards), so an unconditional set leaves the last one winning.
      this.index.set(name, lumpIndex);
    }
  }

  private fingerprint: string | null = null;

  /**
   * Stable 64-bit content fingerprint (16 hex chars) of the base WAD and its
   * ordered overlays. Any byte edit, reorder, or added/removed overlay changes
   * it; filenames don't. Two independent 32-bit word hashes (FNV-1a and a
   * murmur3-style mix) run in one pass, ~tens of ms for a 28 MB IWAD; cached.
   */
  contentFingerprint(): string {
    if (this.fingerprint !== null) return this.fingerprint;
    let h1 = 0x811c9dc5 | 0;
    let h2 = 0x9747b28c | 0;
    const mix = (k: number): void => {
      h1 = Math.imul(h1 ^ k, 0x01000193);
      let m = Math.imul(k, 0xcc9e2d51);
      m = (m << 15) | (m >>> 17);
      m = Math.imul(m, 0x1b873593);
      h2 ^= m;
      h2 = (h2 << 13) | (h2 >>> 19);
      h2 = (Math.imul(h2, 5) + 0xe6546b64) | 0;
    };
    for (const src of this.sources) {
      mix(src.byteLength); // separates sources so boundaries/order matter
      const words = src.byteLength >>> 2;
      const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
      for (let i = 0; i < words; i++) mix(view.getUint32(i * 4, true));
      let tail = 0;
      for (let i = words * 4; i < src.byteLength; i++) tail = (tail << 8) | src[i];
      mix(tail);
    }
    const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
    this.fingerprint = hex(h1) + hex(h2);
    return this.fingerprint;
  }

  /** W_CheckNumForName — returns -1 if absent. */
  checkNumForName(name: string): number {
    const i = this.index.get(name.toUpperCase());
    return i === undefined ? -1 : i;
  }

  /** W_GetNumForName — throws if absent. */
  getNumForName(name: string): number {
    const i = this.checkNumForName(name);
    if (i < 0) throw new Error(`W_GetNumForName: ${name} not found`);
    return i;
  }

  /** W_CacheLumpNum — a view into the WAD, not a copy. Do not mutate. */
  lumpNum(num: number): Uint8Array<ArrayBuffer> {
    const l = this.lumps[num];
    if (!l) throw new Error(`W_CacheLumpNum: ${num} out of range`);
    const bytes = this.sources[l.sourceIndex];
    return bytes.subarray(l.pos, l.pos + l.size);
  }

  /** W_CacheLumpName */
  lump(name: string): Uint8Array<ArrayBuffer> {
    return this.lumpNum(this.getNumForName(name));
  }
}

/** doomdef.h GameMode_t — full IWAD edition classification. */
export type GameMode = 'shareware' | 'registered' | 'retail' | 'commercial';

/** d_main.c IdentifyVersion: infer IWAD edition from its map lumps. */
export function detectGameMode(wad: Pick<Wad, 'checkNumForName'>): GameMode {
  if (wad.checkNumForName('MAP01') >= 0) return 'commercial';
  if (wad.checkNumForName('E4M1') >= 0) return 'retail';
  if (wad.checkNumForName('E2M1') >= 0 || wad.checkNumForName('E3M1') >= 0) return 'registered';
  return 'shareware';
}

/** List 1-based Doom 1 episodes (1..4) whose ExM1 map exists in this WAD. */
export function availableEpisodes(wad: Pick<Wad, 'checkNumForName'>): number[] {
  const eps: number[] = [];
  for (let ep = 1; ep <= 4; ep++) {
    if (wad.checkNumForName(`E${ep}M1`) >= 0) eps.push(ep);
  }
  return eps;
}

const REQUIRED_IWAD_LUMPS = ['PLAYPAL', 'COLORMAP', 'PNAMES', 'TEXTURE1', 'S_START', 'S_END'] as const;

/**
 * Validate that a loaded WAD has the required core lumps and Doom 1 episode
 * maps so a corrupt, non-DOOM, or unsupported DOOM II IWAD never bricks startup.
 */
export function validatePlayableWad(wad: Pick<Wad, 'checkNumForName'>): { ok: true; gameMode: GameMode } | { ok: false; reason: string } {
  const gameMode = detectGameMode(wad);
  if (gameMode === 'commercial' && wad.checkNumForName('E1M1') < 0) {
    return {
      ok: false,
      reason: 'DOOM II (MAP01) IWADs are not yet supported — please load DOOM / The Ultimate DOOM (DOOM.WAD) or Freedoom: Phase 1 (freedoom1.wad).',
    };
  }
  for (const lump of REQUIRED_IWAD_LUMPS) {
    if (wad.checkNumForName(lump) < 0) {
      return { ok: false, reason: `WAD is missing required lump "${lump}".` };
    }
  }
  if (availableEpisodes(wad).length === 0) {
    return { ok: false, reason: 'WAD contains no Doom 1 episode maps (expected E1M1..E4M9).' };
  }
  return { ok: true, gameMode };
}

export type WadSource = 'bundled' | 'custom';

export interface WadInfo {
  readonly source: WadSource;
  readonly fileName: string;
  readonly gameMode: GameMode;
  readonly episodes: readonly number[];
  readonly byteLength: number;
  readonly isFreedoom: boolean;
  readonly pwadNames: readonly string[];
  /** Full human-readable display label, e.g. "The Ultimate DOOM (DOOM.WAD)". */
  readonly title: string;
  /** Compact toolbar pill label, e.g. "Ultimate DOOM" or "Shareware". */
  readonly shortLabel: string;
  /**
   * Save-slot scope: '' for unmodified bundled Shareware (legacy keys), else
   * `<gameMode>:<content fingerprint of base + ordered overlays>`.
   */
  readonly saveScopeKey: string;
}

/** Exact byte size of canonical DOOM Shareware v1.9 (doom1.wad). */
export const CANONICAL_SHAREWARE_V19_BYTES = 4_196_020;

/** Inspect a loaded WAD and return human-readable edition metadata for UI & diagnostics. */
export function inspectWad(
  wad: Pick<Wad, 'checkNumForName' | 'lumps' | 'byteLength' | 'contentFingerprint'>,
  opts: {
    source?: WadSource;
    fileName?: string;
    pwadNames?: readonly string[];
  } = {},
): WadInfo {
  const source: WadSource = opts.source ?? 'bundled';
  const fileName = opts.fileName ?? 'doom1.wad';
  const pwadNames = opts.pwadNames ? [...opts.pwadNames] : [];
  const gameMode = detectGameMode(wad);
  const episodes = availableEpisodes(wad);
  const isFreedoom = wad.checkNumForName('FREEDOOM') >= 0;

  let editionTitle: string;
  let shortLabel: string;
  if (isFreedoom && gameMode === 'retail') {
    editionTitle = 'Freedoom: Phase 1';
    shortLabel = 'Freedoom 1';
  } else if (gameMode === 'retail') {
    editionTitle = 'The Ultimate DOOM';
    shortLabel = 'Ultimate DOOM';
  } else if (gameMode === 'registered') {
    editionTitle = 'DOOM Registered';
    shortLabel = 'DOOM (Ep 1-3)';
  } else if (gameMode === 'commercial') {
    editionTitle = 'DOOM II';
    shortLabel = 'DOOM II';
  } else {
    editionTitle = wad.byteLength === CANONICAL_SHAREWARE_V19_BYTES ? 'DOOM Shareware v1.9' : 'DOOM Shareware';
    shortLabel = 'Shareware';
  }

  const pwadSuffix = pwadNames.length > 0 ? ` + ${pwadNames.join(', ')}` : '';
  const title = `${editionTitle} (${fileName}${pwadSuffix})`;
  if (pwadNames.length > 0) {
    shortLabel = `${shortLabel} +${pwadNames.length} PWAD`;
  }

  // Bundled doom1.wad without PWADs keeps empty scope key so existing localStorage save slots remain untouched.
  // Everything else is keyed by content, not size/lump count/filenames, so an
  // edited WAD never shares (and overwrites) another WAD's save slots.
  const saveScopeKey = source === 'bundled' && pwadNames.length === 0
    ? ''
    : `${gameMode}:${wad.contentFingerprint()}`;

  return {
    source,
    fileName,
    gameMode,
    episodes,
    byteLength: wad.byteLength,
    isFreedoom,
    pwadNames,
    title,
    shortLabel,
    saveScopeKey,
  };
}
