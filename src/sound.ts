// Browser audio backend for the sound API in s_sound.ts. Decodes DMX sound
// lumps (DS*) into Web Audio buffers, manages DOOM's 8-channel SFX mixer with
// per-origin replacement, singularity, priority stealing, and live spatial
// updates (s_sound.c), and drives the OPL2 MUS synth in an AudioWorklet.

import {
  setSoundBackend,
  type SoundBackend,
  type SoundListener,
  type SoundOrigin,
} from './s_sound.js';
import { parseMus } from './mus.js';
import type { Wad } from './wad.js';

const FRACUNIT = 65536;

// s_sound.c spatialization & channel limits.
export const S_CLOSE_DIST = 200;
export const S_CLIPPING_DIST = 1200;
/** Vanilla S_STEREO_SWING = 96 out of 128 (0.75), never hard-muting one ear. */
export const S_STEREO_SWING = 96 / 128;
/** E1M8 / gamemap == 8 minimum attenuation floor (15/127, no distance cutoff). */
export const S_E1M8_MIN_VOL = 15 / 127;
export const MAX_SFX_CHANNELS = 8;

/** Calibrated full-scale mix gains (OPL2 RMS is quieter than 8-bit DMX PCM). */
export const SFX_BASE_GAIN = 0.45;
export const MUSIC_BASE_GAIN = 0.8;

const SINGULARITY_SFX = new Set(['sfx_itemup', 'sfx_tink']);

// Vanilla linuxdoom-1.10/sounds.c S_sfx[] priority table (lower = more important).
const SFX_PRIORITY: Record<string, number> = {
  // Highest priority: deaths, teleports, arch-vile fire
  sfx_telept: 32, sfx_pldeth: 32, sfx_pdiehi: 32,
  sfx_brsdth: 32, sfx_cybdth: 32, sfx_spidth: 32, sfx_bspdth: 32,
  sfx_vildth: 32, sfx_kntdth: 32, sfx_pedth: 32, sfx_skedth: 32,
  sfx_flame: 32, sfx_flamst: 32,
  // Explosions, powerups, chat tink
  sfx_barexp: 60, sfx_tink: 60, sfx_getpow: 60, sfx_radio: 60,
  // Weapons
  sfx_pistol: 64, sfx_shotgn: 64, sfx_sgcock: 64, sfx_dshtgn: 64,
  sfx_dbopn: 64, sfx_dbload: 64, sfx_dbcls: 64, sfx_chgun: 64,
  sfx_plasma: 64, sfx_bfg: 64, sfx_rlaunc: 64, sfx_punch: 64,
  sfx_sawup: 64, sfx_sawful: 64, sfx_sawhit: 64,
  // Missiles, monster attacks, footsteps, regular monster deaths
  sfx_rxplod: 70, sfx_firsht: 70, sfx_firxpl: 70,
  sfx_sklatk: 70, sfx_sgtatk: 70, sfx_skepch: 70, sfx_vilatk: 70,
  sfx_claw: 70, sfx_skeswg: 70, sfx_hoof: 70, sfx_metal: 70,
  sfx_manatk: 70, sfx_mandth: 70, sfx_skeact: 70, sfx_skesit: 70,
  sfx_skeatk: 70, sfx_sssit: 70, sfx_ssdth: 70, sfx_keenpn: 70, sfx_keendt: 70,
  sfx_bospit: 70, sfx_boscub: 70, sfx_bossit: 70, sfx_bospn: 70, sfx_bosdth: 70,
  sfx_podth1: 70, sfx_podth2: 70, sfx_podth3: 70,
  sfx_bgdth1: 70, sfx_bgdth2: 70, sfx_sgtdth: 70, sfx_cacdth: 70, sfx_skldth: 70,
  // Switches, pickups, gibs, wall use
  sfx_swtchn: 78, sfx_swtchx: 78, sfx_slop: 78,
  sfx_itemup: 78, sfx_wpnup: 78, sfx_noway: 78,
  // Boss / heavy sight alerts
  sfx_brssit: 90, sfx_spisit: 90, sfx_bspsit: 90, sfx_kntsit: 90,
  sfx_vilsit: 90, sfx_mansit: 90, sfx_pesit: 90, sfx_cybsit: 92,
  // Pain & oof
  sfx_plpain: 96, sfx_dmpain: 96, sfx_popain: 96, sfx_vipain: 96,
  sfx_mnpain: 96, sfx_pepain: 96, sfx_oof: 96,
  // Regular monster sight alerts
  sfx_posit1: 98, sfx_posit2: 98, sfx_posit3: 98,
  sfx_bgsit1: 98, sfx_bgsit2: 98, sfx_sgtsit: 98, sfx_cacsit: 98,
  // World machinery & spider/vile footsteps
  sfx_pstart: 100, sfx_pstop: 100, sfx_doropn: 100, sfx_dorcls: 100,
  sfx_bdopn: 100, sfx_bdcls: 100, sfx_itmbk: 100, sfx_bspwlk: 100, sfx_vilact: 100,
  // Continuous low-priority hums / stone movement / idle growls
  sfx_sawidl: 118, sfx_stnmov: 119,
  sfx_posact: 120, sfx_bgact: 120, sfx_dmact: 120, sfx_bspact: 120,
};

/** Reject empty names, "sfx_None", and mobjInfo's "0" sentinel strings. */
export function isValidSfxName(sfx: string | null | undefined): sfx is string {
  return typeof sfx === 'string' && sfx.length > 4 && sfx !== 'sfx_None' && sfx.startsWith('sfx_');
}

/** Map a DOOM sfx_* name to its WAD lump name (DS*). */
export function lumpForSfx(sfx: string): string {
  if (sfx === 'sfx_chgun') return 'DSPISTOL'; // vanilla: chaingun links to pistol
  return 'DS' + sfx.slice(4).toUpperCase();   // sfx_pistol -> DSPISTOL
}

export function sfxPriority(sfx: string): number {
  return SFX_PRIORITY[sfx] ?? 64;
}

export function isSingularitySfx(sfx: string): boolean {
  return SINGULARITY_SFX.has(sfx);
}

/** Vanilla s_sound.c checks `gamemap == 8` (E1M8..E4M8, MAP08) to disable cutoff. */
export function isBossMap(mapName: string | undefined): boolean {
  if (!mapName) return false;
  const exmy = /^E\d+M(\d+)$/i.exec(mapName);
  if (exmy) return parseInt(exmy[1], 10) === 8;
  const mapxx = /^MAP(\d+)$/i.exec(mapName);
  if (mapxx) return parseInt(mapxx[1], 10) === 8;
  return false;
}

/** Music track selection helpers (d_main.c / wi_stuff.c / f_finale.c). */
export function titleMusicFor(hasLump: (name: string) => boolean): string {
  // AdLib/OPL prefers D_INTROA (non-looping fanfare), falling back to D_INTRO.
  if (hasLump('D_INTROA')) return 'D_INTROA';
  if (hasLump('D_INTRO')) return 'D_INTRO';
  return 'D_DM2TTL';
}

export function intermissionMusicFor(hasLump: (name: string) => boolean): string {
  if (hasLump('MAP01') && hasLump('D_DM2INT')) return 'D_DM2INT';
  return 'D_INTER';
}

export function finaleMusicFor(hasLump: (name: string) => boolean): string {
  if (hasLump('MAP01') && hasLump('D_READ_M')) return 'D_READ_M';
  return 'D_VICTOR';
}

/**
 * Vanilla s_sound.c spmus[] Episode 4 ("Thy Flesh Consumed") track table.
 * Retail Ultimate DOOM (DOOM.WAD) ships no D_E4M1..D_E4M9 lumps and reuses
 * tracks from Episodes 1-3; WADs that include explicit D_E4M* lumps (such as
 * Freedoom: Phase 1 or custom PWADs) take precedence.
 */
export const E4_FALLBACK_MUSIC: readonly string[] = [
  'D_E3M4', // E4M1: Hell Beneath
  'D_E3M2', // E4M2: Perfect Hatred
  'D_E3M3', // E4M3: Sever the Wicked
  'D_E1M5', // E4M4: Unruly Evil
  'D_E2M7', // E4M5: They Will Repent
  'D_E2M4', // E4M6: Against Thee Wickedly
  'D_E2M6', // E4M7: And Hell Followed
  'D_E2M5', // E4M8: Unto the Cruel
  'D_E1M9', // E4M9: Fear
];

export function levelMusicFor(
  mapName: string,
  hasLump?: (name: string) => boolean,
): string {
  const upper = mapName.toUpperCase();
  const direct = 'D_' + upper;
  if (!hasLump || hasLump(direct)) return direct;
  const e4 = /^E4M([1-9])$/.exec(upper);
  if (e4) {
    const fallback = E4_FALLBACK_MUSIC[parseInt(e4[1], 10) - 1];
    if (fallback && hasLump(fallback)) return fallback;
  }
  return direct;
}

export interface DecodedDmx {
  sampleRate: number;
  samples: Float32Array;
}

/** Decode a DMX format-3 sound lump (8-byte header + 8-bit unsigned PCM). */
export function decodeDmxSound(raw: Uint8Array): DecodedDmx | null {
  if (raw.byteLength < 8) return null;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (dv.getUint16(0, true) !== 3) return null; // must be DMX sound format 3
  const rawRate = dv.getUint16(2, true);
  const sampleRate = rawRate >= 3000 && rawRate <= 192000 ? rawRate : 11025;
  const n = dv.getUint32(4, true);

  // DMX pads 16 bytes at each end (copies of first/last sample); trim to avoid clicks.
  let start = 8;
  let end = Math.min(8 + n, raw.byteLength);
  if (end - start > 32) { start += 16; end -= 16; }
  const len = end - start;
  if (len <= 0) return null;

  const samples = new Float32Array(len);
  for (let i = 0; i < len; i++) samples[i] = (raw[start + i] - 128) / 128;
  return { sampleRate, samples };
}

export interface SpatialParams {
  audible: boolean;
  vol: number;
  pan: number;
}

/** Listener state in map units + BAM angle (matching vanilla S_AdjustSoundParams). */
export interface ListenerPose {
  x: number;
  y: number;
  angle: number;
}

/**
 * Compute distance attenuation (0..1) and stereo pan (-S_STEREO_SWING..+S_STEREO_SWING).
 * Origin coordinates are fixed_t; listener coordinates are map units + BAM.
 */
export function computeSpatialParams(
  origin: SoundOrigin | null,
  listener: ListenerPose,
  bossMap: boolean,
): SpatialParams {
  if (!origin || origin.player) return { audible: true, vol: 1, pan: 0 };

  const dx = origin.x / FRACUNIT - listener.x;
  const dy = origin.y / FRACUNIT - listener.y;
  const dist = Math.hypot(dx, dy);

  let vol: number;
  if (bossMap) {
    // E1M8 (gamemap == 8): never clipped; floor at 15/127 past S_CLIPPING_DIST.
    if (dist <= S_CLOSE_DIST) vol = 1;
    else if (dist >= S_CLIPPING_DIST) vol = S_E1M8_MIN_VOL;
    else {
      const t = (S_CLIPPING_DIST - dist) / (S_CLIPPING_DIST - S_CLOSE_DIST);
      vol = S_E1M8_MIN_VOL + (1 - S_E1M8_MIN_VOL) * t;
    }
  } else {
    if (dist > S_CLIPPING_DIST) return { audible: false, vol: 0, pan: 0 };
    vol = dist <= S_CLOSE_DIST ? 1 : (S_CLIPPING_DIST - dist) / (S_CLIPPING_DIST - S_CLOSE_DIST);
  }

  // Coincident origin (e.g. player rocket/plasma spawned at listener x/y): center pan.
  if (dx === 0 && dy === 0) return { audible: true, vol, pan: 0 };

  // Stereo: source angle relative to listener facing. Left is +90 deg CCW -> negative pan.
  const rel = Math.atan2(dy, dx) - (listener.angle / 4294967296) * Math.PI * 2;
  const pan = Math.max(-S_STEREO_SWING, Math.min(S_STEREO_SWING, -Math.sin(rel) * S_STEREO_SWING));
  return { audible: true, vol, pan };
}

export interface SfxVoiceHandle {
  setGain(vol: number): void;
  setPan(pan: number): void;
  stop(): void;
}

export interface ActiveSfxChannel {
  origin: SoundOrigin | null;
  sfx: string;
  vol: number;
  pan: number;
  effPriority: number;
  seq: number;
  handle: SfxVoiceHandle;
}

export type CreateVoiceFn = (
  sfx: string,
  vol: number,
  pan: number,
  onEnded: () => void,
) => SfxVoiceHandle | null;

/**
 * Pure, Web-Audio-independent 8-channel SFX mixer implementing vanilla DOOM's
 * s_sound.c channel rules: 1-sound-per-origin, global singularity, priority +
 * distance stealing, live spatial updates, and out-of-range culling.
 */
export class SfxChannelEngine {
  private channels: ActiveSfxChannel[] = [];
  private seqCounter = 0;
  private lx = 0;
  private ly = 0;
  private lang = 0;
  private listenerObj: SoundListener | null = null;
  private bossMap = false;

  get activeCount(): number { return this.channels.length; }
  getActiveChannels(): readonly ActiveSfxChannel[] { return this.channels; }
  isBossMapActive(): boolean { return this.bossMap; }

  setListener(x: number, y: number, angleBam: number): void {
    this.listenerObj = null;
    this.lx = x / FRACUNIT;
    this.ly = y / FRACUNIT;
    this.lang = angleBam;
  }

  private currentListener(): ListenerPose {
    if (this.listenerObj) {
      this.lx = this.listenerObj.x / FRACUNIT;
      this.ly = this.listenerObj.y / FRACUNIT;
      this.lang = this.listenerObj.angle;
    }
    return { x: this.lx, y: this.ly, angle: this.lang };
  }

  /** Reset all channels on level load / respawn / intermission / title. */
  start(mapName?: string): void {
    this.stopAll();
    this.bossMap = isBossMap(mapName);
  }

  stopAll(): void {
    const old = this.channels;
    this.channels = [];
    for (const ch of old) ch.handle.stop();
  }

  stopSound(origin: SoundOrigin): void {
    for (let i = this.channels.length - 1; i >= 0; i--) {
      if (this.channels[i].origin === origin) {
        const [ch] = this.channels.splice(i, 1);
        ch.handle.stop();
      }
    }
  }

  private effectivePriority(sfx: string, vol: number): number {
    return sfxPriority(sfx) + Math.round((1 - Math.max(0, Math.min(1, vol))) * 64);
  }

  startSound(
    origin: SoundOrigin | null,
    sfx: string,
    hasSound: (sfx: string) => boolean,
    createVoice: CreateVoiceFn,
  ): boolean {
    // Validate BEFORE stopping any active sound on `origin` (guards "0" / "sfx_None").
    if (!isValidSfxName(sfx)) return false;

    const spatial = computeSpatialParams(origin, this.currentListener(), this.bossMap);
    if (!spatial.audible) return false;

    // Missing lump in this WAD: do not interrupt an existing sound on `origin`.
    if (!hasSound(sfx)) return false;

    // Global singularity (sfx_itemup, sfx_tink): at most one playing globally.
    if (isSingularitySfx(sfx)) {
      for (let i = this.channels.length - 1; i >= 0; i--) {
        if (this.channels[i].sfx === sfx) {
          const [ch] = this.channels.splice(i, 1);
          ch.handle.stop();
        }
      }
    }

    // 1-sound-per-origin rule for any non-null origin (including player.mo).
    if (origin !== null) {
      this.stopSound(origin);
    }

    const effPriority = this.effectivePriority(sfx, spatial.vol);

    // 8-channel cap: steal the lowest-importance (highest effPriority, oldest) channel
    // if and only if its effective priority is >= the new sound's effective priority.
    if (this.channels.length >= MAX_SFX_CHANNELS) {
      let victimIdx = -1;
      for (let i = 0; i < this.channels.length; i++) {
        const c = this.channels[i];
        if (
          victimIdx < 0 ||
          c.effPriority > this.channels[victimIdx].effPriority ||
          (c.effPriority === this.channels[victimIdx].effPriority && c.seq < this.channels[victimIdx].seq)
        ) {
          victimIdx = i;
        }
      }
      if (victimIdx < 0 || this.channels[victimIdx].effPriority < effPriority) return false;
      const [victim] = this.channels.splice(victimIdx, 1);
      victim.handle.stop();
    }

    const seq = ++this.seqCounter;
    let channel: ActiveSfxChannel | null = null;
    const onEnded = (): void => {
      if (!channel) return;
      const idx = this.channels.indexOf(channel);
      if (idx >= 0) this.channels.splice(idx, 1);
    };

    const handle = createVoice(sfx, spatial.vol, spatial.pan, onEnded);
    if (!handle) return false;

    channel = {
      origin,
      sfx,
      vol: spatial.vol,
      pan: spatial.pan,
      effPriority,
      seq,
      handle,
    };
    this.channels.push(channel);
    return true;
  }

  /** Recompute gain/pan for all active positioned channels and cull out-of-range ones. */
  updateSounds(listener?: SoundListener): void {
    if (listener) this.listenerObj = listener;
    const pose = this.currentListener();

    for (let i = this.channels.length - 1; i >= 0; i--) {
      const ch = this.channels[i];
      if (!ch.origin || ch.origin.player) continue;

      const spatial = computeSpatialParams(ch.origin, pose, this.bossMap);
      if (!spatial.audible) {
        this.channels.splice(i, 1);
        ch.handle.stop();
        continue;
      }
      ch.vol = spatial.vol;
      ch.pan = spatial.pan;
      ch.effPriority = this.effectivePriority(ch.sfx, spatial.vol);
      ch.handle.setGain(spatial.vol);
      ch.handle.setPan(spatial.pan);
    }
  }
}

export interface Audio {
  /** Player position/facing in fixed_t / BAM, for positional sfx. */
  setListener(x: number, y: number, angleBam: number): void;
  /** Update live spatial gain/pan for active SFX channels and cull out-of-range ones. */
  updateSounds(listener?: SoundListener): void;
  /** Stop every active SFX channel immediately. */
  stopAllSfx(): void;
  /** Pause/resume music cleanly without muting UI/menu click SFX. */
  pause(): void;
  resume(): void;
  /** Resume the context — call from user gestures; retries if still suspended. */
  unlock(): void;
  changeMusic(name: string, loop: boolean): void;
  stopMusic(): void;
  /** Menu sound/music volume, 0..1 (scaled by calibrated mix base gains). */
  setSfxVolume(v: number): void;
  setMusicVolume(v: number): void;
  /** Read-only diagnostic helpers. */
  getActiveSfxCount(): number;
  getCurrentMusic(): string;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

export function createAudio(wad: Wad): Audio {
  const ctx = new AudioContext();
  const master = ctx.createGain();
  master.gain.value = SFX_BASE_GAIN;
  master.connect(ctx.destination);

  const engine = new SfxChannelEngine();
  const cache = new Map<string, AudioBuffer | null>();

  // Music runs on the audio thread in an AudioWorklet, so the main thread pays
  // NOTHING for OPL synthesis. GENMIDI is handed over once at construction;
  // each track's MUS score is posted to the processor.
  let musicPort: MessagePort | null = null;
  let currentMusic = '';
  let currentLoop = true;
  let musicPaused = false;
  let mgain: GainNode | null = null;
  if (wad.checkNumForName('GENMIDI') >= 0) {
    const mg = mgain = ctx.createGain();
    mg.gain.value = MUSIC_BASE_GAIN;
    mg.connect(ctx.destination);
    const genmidi = wad.lump('GENMIDI').slice(); // own copy, detached from the WAD
    const url = import.meta.url.replace(/[^/]*$/, 'music-worklet.js');
    ctx.audioWorklet.addModule(url).then(() => {
      const node = new AudioWorkletNode(ctx, 'music-processor', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
        processorOptions: { genmidi },
      });
      node.connect(mg);
      musicPort = node.port;
      startPending(); // a track requested before the node was ready
    }).catch((e) => console.error('music worklet failed to load', e));
  }

  // Autoplay policy: nothing sounds until the first user gesture calls unlock().
  // Music requested before then is remembered and started once unlocked & running.
  let unlocked = false;
  let tabHidden = typeof document !== 'undefined' ? document.hidden : false;
  let pendingMusic = '';
  let pendingLoop = true;
  let pendingStarted = false;

  function startPending(): void {
    if (!musicPort || !unlocked || !pendingMusic || pendingStarted) return;
    if (wad.checkNumForName(pendingMusic) < 0) return;
    const mus = parseMus(wad.lump(pendingMusic));
    if (!mus) return;
    const score = mus.score.slice(); // copy out of the WAD, then transfer ownership
    musicPort.postMessage({ type: 'play', score: score.buffer, loop: pendingLoop }, [score.buffer]);
    if (musicPaused) musicPort.postMessage({ type: 'pause' });
    currentMusic = pendingMusic;
    currentLoop = pendingLoop;
    pendingStarted = true;
  }

  function changeMusic(name: string, loop: boolean): void {
    // Don't stutter-restart a looping track that is already playing.
    if (name === currentMusic && loop === currentLoop && loop && pendingStarted) return;
    pendingMusic = name;
    pendingLoop = loop;
    pendingStarted = false;
    if (unlocked) startPending();
  }

  function stopMusic(): void {
    pendingMusic = '';
    currentMusic = '';
    pendingStarted = false;
    musicPort?.postMessage({ type: 'stop' });
  }

  function pause(): void {
    musicPaused = true;
    musicPort?.postMessage({ type: 'pause' });
  }

  function resume(): void {
    musicPaused = false;
    musicPort?.postMessage({ type: 'resume' });
    if (unlocked && !tabHidden && ctx.state === 'suspended') {
      void ctx.resume().then(() => { if (!tabHidden) startPending(); }).catch(() => {});
    }
  }

  function unlock(): void {
    unlocked = true;
    if (!tabHidden && ctx.state === 'suspended') {
      void ctx.resume().then(() => { if (!tabHidden) startPending(); }).catch(() => {});
    }
    startPending();
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      tabHidden = document.hidden;
      if (tabHidden) {
        if (ctx.state === 'running') void ctx.suspend().catch(() => {});
      } else if (unlocked && ctx.state === 'suspended') {
        void ctx.resume().then(() => { if (!tabHidden) startPending(); }).catch(() => {});
      }
    });
  }

  function buffer(sfx: string): AudioBuffer | null {
    const hit = cache.get(sfx);
    if (hit !== undefined) return hit;

    let buf: AudioBuffer | null = null;
    const lname = lumpForSfx(sfx);
    if (wad.checkNumForName(lname) >= 0) {
      const decoded = decodeDmxSound(wad.lump(lname));
      if (decoded) {
        buf = ctx.createBuffer(1, decoded.samples.length, decoded.sampleRate);
        buf.getChannelData(0).set(decoded.samples);
      }
    }
    cache.set(sfx, buf);
    return buf;
  }

  function play(origin: SoundOrigin | null, sfx: string): void {
    if (!unlocked || tabHidden) return; // no audio before first user gesture or while hidden
    engine.startSound(
      origin,
      sfx,
      (name) => buffer(name) !== null,
      (name, vol, pan, onEnded) => {
        const buf = buffer(name);
        if (!buf) return null;
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const g = ctx.createGain();
        g.gain.value = vol;
        const p = ctx.createStereoPanner();
        p.pan.value = pan;
        src.connect(g).connect(p).connect(master);

        let stopped = false;
        const cleanup = (): void => {
          if (stopped) return;
          stopped = true;
          try { src.disconnect(); } catch { /* ignore */ }
          try { g.disconnect(); } catch { /* ignore */ }
          try { p.disconnect(); } catch { /* ignore */ }
        };

        src.onended = () => {
          cleanup();
          onEnded();
        };
        src.start();

        return {
          setGain(v: number) { if (!stopped) g.gain.value = v; },
          setPan(v: number) { if (!stopped) p.pan.value = v; },
          stop() {
            if (stopped) return;
            src.onended = null;
            try { src.stop(); } catch { /* ignore */ }
            cleanup();
          },
        };
      },
    );
  }

  const backend: SoundBackend = {
    startSound: play,
    stopSound: (origin) => engine.stopSound(origin),
    updateSounds: (listener) => engine.updateSounds(listener),
    start: (mapName) => engine.start(mapName),
    pauseSound: pause,
    resumeSound: resume,
    changeMusic,
    stopMusic,
  };
  setSoundBackend(backend);

  return {
    setListener(x, y, angleBam) { engine.setListener(x, y, angleBam); },
    updateSounds(listener) { engine.updateSounds(listener); },
    stopAllSfx() { engine.stopAll(); },
    pause,
    resume,
    unlock,
    changeMusic,
    stopMusic,
    setSfxVolume(v) { master.gain.value = clamp01(v) * SFX_BASE_GAIN; },
    setMusicVolume(v) { if (mgain) mgain.gain.value = clamp01(v) * MUSIC_BASE_GAIN; },
    getActiveSfxCount() { return engine.activeCount; },
    getCurrentMusic() { return currentMusic || pendingMusic; },
  };
}
