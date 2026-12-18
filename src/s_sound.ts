// The sim-facing sound API (s_sound.c's public surface). It is deliberately
// PURE: until a browser audio backend registers via setSoundBackend, every call
// is a no-op. That keeps the headless oracle (timedemo/demotrace) silent AND
// guarantees wiring these calls into the playsim can never shift a P_Random
// draw — sound SELECTION (which does draw) already happens in the action
// functions; this is only playback.

/** Anything with a world position can emit a sound: a mobj, or a sector's
 *  centre (doors/lifts). A truthy `player` marks the local listener (full
 *  volume, no attenuation). */
export interface SoundOrigin {
  x: number;
  y: number;
  player?: unknown;
}

/** Listener position (fixed_t) and facing (BAM), e.g. the local player's mobj. */
export interface SoundListener {
  x: number;
  y: number;
  angle: number;
}

export interface SoundBackend {
  /** origin gives the sound a world position for distance attenuation; null is
   *  full volume (UI, or the local player's own weapon). */
  startSound(origin: SoundOrigin | null, sfx: string): void;
  /** Stop any active sound originating from `origin` (e.g. P_RemoveMobj). */
  stopSound?(origin: SoundOrigin): void;
  /** Update live spatial gain/pan for active channels and cull out-of-range ones. */
  updateSounds?(listener: SoundListener): void;
  /** Reset all active SFX channels on level load / respawn / intermission / title. */
  start?(mapName?: string): void;
  /** Pause / resume music playback (s_sound.c S_PauseSound / S_ResumeSound). */
  pauseSound?(): void;
  resumeSound?(): void;
  changeMusic(name: string, loop: boolean): void;
  stopMusic(): void;
}

let backend: SoundBackend | null = null;
export function setSoundBackend(b: SoundBackend | null): void { backend = b; }

export function S_StartSound(origin: SoundOrigin | null, sfx: string): void {
  backend?.startSound(origin, sfx);
}
/** Play at a fixed world point — fallback when no persistent SoundOrigin exists. */
export function S_StartSoundAt(x: number, y: number, sfx: string): void {
  backend?.startSound({ x, y }, sfx);
}
export function S_StopSound(origin: SoundOrigin): void {
  backend?.stopSound?.(origin);
}
export function S_UpdateSounds(listener: SoundListener): void {
  backend?.updateSounds?.(listener);
}
export function S_Start(mapName?: string): void {
  backend?.start?.(mapName);
}
export function S_PauseSound(): void {
  backend?.pauseSound?.();
}
export function S_ResumeSound(): void {
  backend?.resumeSound?.();
}
export function S_ChangeMusic(name: string, loop: boolean): void {
  backend?.changeMusic(name, loop);
}
export function S_StopMusic(): void {
  backend?.stopMusic();
}
