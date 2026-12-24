// Single-player pause, fixed-timestep clock, and pointer-lock menu policy.
//
// Matches original DOOM (linuxdoom-1.10/p_tick.c P_Ticker):
// - Opening the menu pauses active gameplay (`mode === 'play'`), freezing
//   monsters, projectiles, player damage, moving sectors, and levelTime.
// - Attract demos and title/credits pages keep cycling behind the menu
//   (`!demoplayback` in vanilla), unless explicitly frozen by the toolbar pause.
// - The Pause key toggles an independent gameplay pause (`M_PAUSE` banner).
// - Exiting pointer lock during gameplay (e.g. browser consuming the first
//   Escape press) immediately opens the menu and pauses the game.
// - Resuming from any pause discards elapsed wall time so the sim never suffers
//   a multi-tic catch-up spike.

export type GameMode = 'title' | 'play' | 'intermission' | 'finale' | 'attract';

/** DOOM's tic rate. Every speed constant in the game assumes it. */
export const TICRATE = 35;
export const MS_PER_TIC = 1000 / TICRATE;
export const MAX_FRAME_DT_MS = 250;

/**
 * Window (ms) in which a trailing Escape keydown after a pointer-lock exit is
 * treated as part of the same Escape keypress (for browsers that dispatch both
 * `pointerlockchange` and `keydown('Escape')`).
 */
const DUPLICATE_ESCAPE_WINDOW_MS = 50;

export class SimClock {
  private accumulator = 0;
  private lastMs: number;
  private wasFrozen = false;

  constructor(nowMs: number) {
    this.lastMs = nowMs;
  }

  /** Discard buffered sim time and cap the first resumed frame to <= 1 tic. */
  freeze(nowMs?: number): void {
    this.accumulator = 0;
    this.wasFrozen = true;
    if (nowMs !== undefined) this.lastMs = nowMs;
  }

  /**
   * Advance the clock by one animation frame.
   * Returns `frameDt` (capped wall dt in ms for screen melts / shaders).
   * When `frozen` is true, the sim accumulator is drained so no tics run.
   */
  beginFrame(nowMs: number, frozen: boolean): number {
    const rawDt = Math.max(0, nowMs - this.lastMs);
    this.lastMs = nowMs;
    const frameDt = Math.min(rawDt, MAX_FRAME_DT_MS);
    if (frozen) {
      this.accumulator = 0;
      this.wasFrozen = true;
    } else if (this.wasFrozen) {
      this.wasFrozen = false;
      // Never fast-forward after resuming from pause/menu/wipe (even if the tab
      // was backgrounded between pause and resume): cap to at most one tic.
      this.accumulator = Math.min(frameDt, MS_PER_TIC);
    } else {
      this.accumulator += frameDt;
    }
    return frameDt;
  }

  hasTic(): boolean { return this.accumulator >= MS_PER_TIC; }
  consumeTic(): void { this.accumulator -= MS_PER_TIC; }
  drain(): void { this.accumulator = 0; }
  pendingMs(): number { return this.accumulator; }
}

export interface FreezeContext {
  mode: GameMode;
  menuActive: boolean;
  melting: boolean;
  devFrozen: boolean;
}

export interface PointerLockContext {
  mode: GameMode;
  menuActive: boolean;
  consoleOpen: boolean;
}

export interface PointerLockReaction {
  shouldOpenMenu: boolean;
  shouldExitPointerLock: boolean;
  shouldClearInput: boolean;
}

export class PauseController {
  readonly clock: SimClock;
  private toolbarPaused = false;
  private userPaused = false;
  private webConfigOpen = false;
  private pointerLocked = false;
  private programmaticUnlock = false;
  private pointerLockMenuOpenedAt: number | null = null;

  constructor(nowMs: number) {
    this.clock = new SimClock(nowMs);
  }

  /** Toolbar / external pause (post-process editor `#pausebtn`): freezes all modes. */
  toggleToolbarPause(nowMs?: number): boolean {
    this.setToolbarPause(!this.toolbarPaused, nowMs);
    return this.toolbarPaused;
  }

  setToolbarPause(paused: boolean, nowMs?: number): void {
    if (this.toolbarPaused !== paused) this.clock.freeze(nowMs);
    this.toolbarPaused = paused;
  }

  isToolbarPaused(): boolean { return this.toolbarPaused; }

  /** DOOM's Pause key: toggles gameplay pause (only in active play with menu closed). */
  toggleUserPause(mode: GameMode, menuActive: boolean, nowMs?: number): boolean {
    if (mode !== 'play' || menuActive) return false;
    this.userPaused = !this.userPaused;
    this.clock.freeze(nowMs);
    return true;
  }

  setUserPaused(paused: boolean, nowMs?: number): void {
    if (this.userPaused !== paused) this.clock.freeze(nowMs);
    this.userPaused = paused;
  }

  isUserPaused(): boolean { return this.userPaused; }

  /** Modal mobile web settings sheet: pauses active gameplay without showing M_PAUSE. */
  setWebConfigOpen(open: boolean, nowMs?: number): { shouldExitPointerLock: boolean; shouldClearInput: boolean } {
    if (this.webConfigOpen === open) {
      return { shouldExitPointerLock: false, shouldClearInput: false };
    }
    this.webConfigOpen = open;
    this.clock.freeze(nowMs);
    return { shouldExitPointerLock: open, shouldClearInput: open };
  }

  isWebConfigOpen(): boolean { return this.webConfigOpen; }

  /** True when simulation is paused by toolbar, open menu/web config in play, or Pause key. */
  isPaused(mode: GameMode, menuActive: boolean): boolean {
    return this.toolbarPaused || (mode === 'play' && (menuActive || this.userPaused || this.webConfigOpen));
  }

  /** True when the fixed-step simulation loop must not advance this frame. */
  isSimFrozen(ctx: FreezeContext): boolean {
    return this.isPaused(ctx.mode, ctx.menuActive)
      || ctx.melting
      || ctx.mode === 'finale'
      || (ctx.mode === 'play' && ctx.devFrozen);
  }

  /** Show DOOM's M_PAUSE banner only for Pause-key pause while menu is closed. */
  showPauseBanner(mode: GameMode, menuActive: boolean): boolean {
    return mode === 'play' && this.userPaused && !menuActive;
  }

  /** Synchronise clock and pointer-lock/input side effects when menu opens or closes. */
  onMenuActiveChange(active: boolean, nowMs?: number): { shouldExitPointerLock: boolean; shouldClearInput: boolean } {
    this.clock.freeze(nowMs);
    if (!active) this.pointerLockMenuOpenedAt = null;
    return { shouldExitPointerLock: active, shouldClearInput: active };
  }

  /** Mark the next pointer-lock exit as self-initiated so it does not auto-open the menu. */
  markProgrammaticUnlock(): void {
    this.programmaticUnlock = true;
  }

  isPointerLocked(): boolean { return this.pointerLocked; }

  /**
   * React to `document` `pointerlockchange`.
   * When pointer lock drops unexpectedly during gameplay (most commonly because
   * the browser consumed the first Escape press to exit pointer lock), open the
   * menu so the game pauses immediately rather than leaving the player exposed.
   */
  handlePointerLockChange(nowLocked: boolean, ctx: PointerLockContext, nowMs: number): PointerLockReaction {
    const wasLocked = this.pointerLocked;
    const wasProgrammatic = this.programmaticUnlock;
    this.pointerLocked = nowLocked;
    this.programmaticUnlock = false;

    if (nowLocked) {
      if (ctx.menuActive || ctx.consoleOpen || ctx.mode !== 'play') {
        this.programmaticUnlock = true;
        return { shouldOpenMenu: false, shouldExitPointerLock: true, shouldClearInput: false };
      }
      return { shouldOpenMenu: false, shouldExitPointerLock: false, shouldClearInput: false };
    }

    if (wasLocked) {
      const shouldOpenMenu = !wasProgrammatic && ctx.mode === 'play' && !ctx.menuActive && !ctx.consoleOpen;
      if (shouldOpenMenu) this.pointerLockMenuOpenedAt = nowMs;
      return { shouldOpenMenu, shouldExitPointerLock: false, shouldClearInput: true };
    }

    return { shouldOpenMenu: false, shouldExitPointerLock: false, shouldClearInput: false };
  }

  /**
   * Absorb a trailing Escape keydown if the browser dispatched both
   * `pointerlockchange` and `keydown('Escape')` for the same Escape press.
   */
  shouldSuppressDuplicateEscape(nowMs: number): boolean {
    if (this.pointerLockMenuOpenedAt === null) return false;
    const elapsed = nowMs - this.pointerLockMenuOpenedAt;
    this.pointerLockMenuOpenedAt = null;
    return elapsed >= 0 && elapsed < DUPLICATE_ESCAPE_WINDOW_MS;
  }
}
