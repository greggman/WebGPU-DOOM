// Declarative scenario DSL & vanilla Doom 1.9 (.lmp) compiler.
//
// Authoring a new visual regression scenario (such as testing weapon behavior,
// combat, palette flashes, or automap) is just composing TimelineBuilder steps.
// The same timeline compiles cleanly into:
//   - A genuine vanilla Doom 1.9 binary `.lmp` file (for `custom-lmp` scenarios)
//   - A deterministic `.doomscript` + WebGPU-DOOM tic sequence (for `scripted`
//     live-play scenarios that also use cheats like `idchoppers`/`idfa` or keys
//     like `Tab` automap!).

import type { ComparisonThresholds, TelemetryCheckOptions } from './compare.js';

/** Vanilla Doom ticcmd button flags (d_event.h). */
export const BT_ATTACK = 1;
export const BT_USE = 2;
export const BT_CHANGE = 4;
export const BT_WEAPONSHIFT = 3;

/** Vanilla Doom keyboard constants (doomkeys.h). */
export const KEY_TAB = 9;
export const KEY_EQUALS = 61;
export const KEY_MINUS = 45;
export const KEY_ZERO = 48;
export const KEY_F = 102;
export const KEY_G = 103;

/** Vanilla Doom 1.9 demo constants. */
export const VANILLA_DEMO_VERSION = 109;
export const DEMOMARKER = 0x80;

/**
 * Encode a vanilla weapon-change button bitmask.
 * Vanilla slots (wp_*): 0=fist/chainsaw, 1=pistol, 2=shotgun, 3=chaingun,
 * 4=rocket, 5=plasma, 6=bfg.
 */
export function weaponChangeButton(weaponSlot: number): number {
  return BT_CHANGE | ((weaponSlot & 7) << BT_WEAPONSHIFT);
}

/**
 * Convert a desired turn in degrees (+ = left/CCW, - = right/CW) into exact
 * vanilla Doom 1.9 demo-quantized angleTurn (high byte only: 256 steps / 360 deg).
 */
export function angleTurnForDegrees(degrees: number): number {
  const byteSteps = Math.round((degrees / 360) * 256);
  const clamped = Math.max(-128, Math.min(127, byteSteps));
  return clamped << 8;
}

export interface ScriptTicCmd {
  forwardMove?: number;
  sideMove?: number;
  angleTurn?: number;
  buttons?: number;
}

export type ScriptEvent =
  | { tic: number; kind: 'cheat'; text: string }
  | { tic: number; kind: 'key'; keycode: number };

export interface CompiledTimeline {
  cmds: Array<{ forwardMove: number; sideMove: number; angleTurn: number; buttons: number }>;
  events: ScriptEvent[];
  captureTics: number[];
}

/**
 * Fluent builder for deterministic per-tic gameplay timelines.
 *
 * Tic numbering convention (shared identically by Chocolate Doom & WebGPU-DOOM):
 *   - Tic 0 runs first and produces `levelTime === 1`.
 *   - Tic k runs `events` scheduled at `k` (for k >= 1), then `cmds[k]`, producing
 *     `levelTime === k + 1`.
 *   - Call `.capture()` at any point to snapshot the frame resulting from the
 *     most recently appended tic!
 */
export class TimelineBuilder {
  private readonly cmds: Array<{
    forwardMove: number;
    sideMove: number;
    angleTurn: number;
    buttons: number;
  }> = [];
  private readonly events: ScriptEvent[] = [];
  private readonly captures = new Set<number>();

  /** Current 0-based next-tic index (equals the levelTime produced by the previous tic). */
  get length(): number {
    return this.cmds.length;
  }

  /** Append `tics` repetitions of a raw ticcmd. */
  hold(tics: number, cmd: ScriptTicCmd = {}): this {
    const fwd = Math.max(-50, Math.min(50, Math.round(cmd.forwardMove ?? 0)));
    const side = Math.max(-50, Math.min(50, Math.round(cmd.sideMove ?? 0)));
    // Quantize to vanilla 1.9 demo high-byte turn precision so .lmp & live match.
    const turn = ((Math.round((cmd.angleTurn ?? 0) / 256)) << 8) | 0;
    const buttons = (cmd.buttons ?? 0) & 0xff;
    for (let i = 0; i < tics; i++) {
      this.cmds.push({ forwardMove: fwd, sideMove: side, angleTurn: turn, buttons });
    }
    return this;
  }

  /** Stand still for `tics` game tics. */
  idle(tics: number): this {
    return this.hold(tics);
  }

  /** Move forward (positive) or backward (negative). Vanilla walk=25, run=50. */
  moveForward(speed: number, tics: number, extra: Omit<ScriptTicCmd, 'forwardMove'> = {}): this {
    return this.hold(tics, { ...extra, forwardMove: speed });
  }

  /** Strafe right (positive) or left (negative). Vanilla walk=24, run=40. */
  strafe(speed: number, tics: number, extra: Omit<ScriptTicCmd, 'sideMove'> = {}): this {
    return this.hold(tics, { ...extra, sideMove: speed });
  }

  /** Turn smoothly across `tics` tics by approximately `totalDegrees` (+ left, - right). */
  turnDegrees(totalDegrees: number, tics = 4, extra: Omit<ScriptTicCmd, 'angleTurn'> = {}): this {
    const totalSteps = Math.round((totalDegrees / 360) * 256);
    const base = Math.trunc(totalSteps / tics);
    let rem = totalSteps - base * tics;
    for (let i = 0; i < tics; i++) {
      let step = base;
      if (rem > 0) {
        step += 1;
        rem -= 1;
      } else if (rem < 0) {
        step -= 1;
        rem += 1;
      }
      this.hold(1, { ...extra, angleTurn: step << 8 });
    }
    return this;
  }

  /** Hold fire (BT_ATTACK) for `tics` tics. */
  fire(tics = 4, extra: Omit<ScriptTicCmd, 'buttons'> = {}): this {
    return this.hold(tics, { ...extra, buttons: BT_ATTACK });
  }

  /** Press USE (BT_USE) for 1 tic (open doors / flip switches), optionally holding idle after. */
  use(waitAfterTics = 0): this {
    this.hold(1, { buttons: BT_USE });
    if (waitAfterTics > 0) this.idle(waitAfterTics);
    return this;
  }

  /**
   * Request a weapon switch via vanilla BT_CHANGE button bits for 1 tic.
   * Slots: 0=fist/chainsaw, 1=pistol, 2=shotgun, 3=chaingun, 4=rocket.
   */
  selectWeapon(weaponSlot: number, waitTics = 0): this {
    this.hold(1, { buttons: weaponChangeButton(weaponSlot) });
    if (waitTics > 0) this.idle(waitTics);
    return this;
  }

  /**
   * Inject a vanilla cheat code (e.g. 'idfa', 'idkfa', 'idchoppers', 'iddqd')
   * at the start of the NEXT tic (live scripted scenarios only; requires tic >= 1).
   */
  cheat(code: string): this {
    if (this.cmds.length === 0) {
      // Ensure level is loaded (levelTime >= 1) before ST_Responder receives cheats.
      this.idle(1);
    }
    const clean = code.trim().toLowerCase();
    if (!/^[a-z0-9]+$/.test(clean)) {
      throw new Error(`Invalid cheat code: ${JSON.stringify(code)}`);
    }
    this.events.push({ tic: this.cmds.length, kind: 'cheat', text: clean });
    return this;
  }

  /**
   * Inject a single Doom key press+release (e.g. KEY_TAB for automap, KEY_EQUALS
   * for zoom in) at the start of the NEXT tic (live scripted scenarios only).
   */
  pressKey(keycode: number): this {
    if (this.cmds.length === 0) {
      this.idle(1);
    }
    this.events.push({ tic: this.cmds.length, kind: 'key', keycode });
    return this;
  }

  /** Toggle the Automap (KEY_TAB) on the next tic. */
  toggleAutomap(): this {
    return this.pressKey(KEY_TAB);
  }

  /**
   * Mark the frame produced by the most recent tic (levelTime === this.cmds.length)
   * for visual & telemetry capture. If no tics exist yet, appends 1 idle tic first.
   */
  capture(): this {
    if (this.cmds.length === 0) this.idle(1);
    this.captures.add(this.cmds.length);
    return this;
  }

  build(): CompiledTimeline {
    const captureTics = [...this.captures].sort((a, b) => a - b);
    return {
      cmds: this.cmds.map((c) => ({ ...c })),
      events: this.events.map((e) => ({ ...e })),
      captureTics,
    };
  }
}

export interface LmpCompileOptions {
  episode: number;
  map: number;
  /** Vanilla skill 0..4 (0=ITYTD, 1=HNTR, 2=HMP, 3=UV, 4=NM). Default 2 (HMP). */
  skill?: number;
  deathmatch?: boolean;
  respawnMonsters?: boolean;
  fastMonsters?: boolean;
  noMonsters?: boolean;
  cmds: Array<{ forwardMove: number; sideMove: number; angleTurn: number; buttons: number }>;
}

/**
 * Compile a declarative ticcmd list into a genuine vanilla Doom 1.9 `.lmp` file
 * (13-byte header + 4 bytes/tic + 0x80 DEMOMARKER) playable in Chocolate Doom,
 * DOS DOOM.EXE, DSDA-Doom, and WebGPU-DOOM.
 */
export function compileVanillaLmp(opts: LmpCompileOptions): Uint8Array {
  const skill = opts.skill ?? 2;
  const out = new Uint8Array(13 + opts.cmds.length * 4 + 1);
  out[0] = VANILLA_DEMO_VERSION;
  out[1] = skill & 0xff;
  out[2] = opts.episode & 0xff;
  out[3] = opts.map & 0xff;
  out[4] = opts.deathmatch ? 1 : 0;
  out[5] = opts.respawnMonsters ? 1 : 0;
  out[6] = opts.fastMonsters ? 1 : 0;
  out[7] = opts.noMonsters ? 1 : 0;
  out[8] = 0; // consoleplayer
  out[9] = 1; // playeringame[0]
  out[10] = 0;
  out[11] = 0;
  out[12] = 0;

  let p = 13;
  for (const c of opts.cmds) {
    out[p++] = c.forwardMove & 0xff;
    out[p++] = c.sideMove & 0xff;
    out[p++] = (c.angleTurn >> 8) & 0xff;
    out[p++] = c.buttons & 0xff;
  }
  out[p] = DEMOMARKER;
  return out;
}

/** Serialize a CompiledTimeline into the line-based `.doomscript` format read by doom-native-capture. */
export function serializeNativeScript(timeline: CompiledTimeline): string {
  const lines: string[] = ['# Generated by WebGPU-DOOM visual regression DSL'];
  for (const ev of timeline.events) {
    if (ev.kind === 'cheat') {
      lines.push(`CHEAT ${ev.tic} ${ev.text}`);
    } else {
      lines.push(`KEY ${ev.tic} ${ev.keycode}`);
    }
  }
  for (let t = 0; t < timeline.cmds.length; t++) {
    const c = timeline.cmds[t];
    if (c.forwardMove !== 0 || c.sideMove !== 0 || c.angleTurn !== 0 || c.buttons !== 0) {
      lines.push(`CMD ${t} ${c.forwardMove} ${c.sideMove} ${c.angleTurn} ${c.buttons}`);
    }
  }
  return lines.join('\n') + '\n';
}

export interface ScenarioFrameMeta {
  tic: number;
  label: string;
  thresholds?: Partial<ComparisonThresholds>;
  telemetryChecks?: TelemetryCheckOptions;
}

export interface BaseScenario {
  id: string;
  name: string;
  description: string;
  /** Vanilla screenblocks: 10 = full 320x168 + STBAR (default). */
  screenblocks?: number;
  /** Whether HUD pickup/cheat text messages are shown (default true). */
  showMessages?: boolean;
  thresholds?: Partial<ComparisonThresholds>;
  telemetryChecks?: TelemetryCheckOptions;
}

export interface TitleScenario extends BaseScenario {
  kind: 'title';
  pageName?: 'TITLEPIC' | 'CREDIT';
}

export interface BuiltinDemoScenario extends BaseScenario {
  kind: 'builtin-demo';
  demo: 'DEMO1' | 'DEMO2' | 'DEMO3';
  frames: ScenarioFrameMeta[];
}

export interface CustomLmpScenario extends BaseScenario {
  kind: 'custom-lmp';
  episode: number;
  map: number;
  skill?: number;
  fastMonsters?: boolean;
  respawnMonsters?: boolean;
  noMonsters?: boolean;
  timeline: CompiledTimeline;
  frameLabels?: Record<number, string>;
}

export interface ScriptedScenario extends BaseScenario {
  kind: 'scripted';
  episode: number;
  map: number;
  skill?: number;
  fastMonsters?: boolean;
  respawnMonsters?: boolean;
  noMonsters?: boolean;
  /** WebGPU-DOOM vertical auto-aim toggle (default true = vanilla DOOM). */
  autoAim?: boolean;
  timeline: CompiledTimeline;
  frameLabels?: Record<number, string>;
}

export type VisualScenario =
  | TitleScenario
  | BuiltinDemoScenario
  | CustomLmpScenario
  | ScriptedScenario;

export function getScenarioCaptureTics(scenario: VisualScenario): number[] {
  if (scenario.kind === 'title') return [0];
  if (scenario.kind === 'builtin-demo') {
    return [...new Set(scenario.frames.map((f) => f.tic))].sort((a, b) => a - b);
  }
  return scenario.timeline.captureTics;
}

export function getScenarioFrameLabel(scenario: VisualScenario, tic: number): string {
  if (scenario.kind === 'title') return scenario.pageName ?? 'TITLEPIC';
  if (scenario.kind === 'builtin-demo') {
    return scenario.frames.find((f) => f.tic === tic)?.label ?? `tic ${tic}`;
  }
  return scenario.frameLabels?.[tic] ?? `tic ${tic}`;
}
