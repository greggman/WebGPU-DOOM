// Mouse control configuration, sensitivity scaling, Y-axis mode (original DOOM
// forward/back movement vs. disabled vs. vertical mouselook), and pitch math.
//
// Kept backend- and DOM-independent so the browser loop and unit tests share
// one source of truth.

import { FRACUNIT } from './m_fixed.js';

/** Number of discrete positions on the Options menu mouse sensitivity slider. */
export const MOUSE_SENS_STEPS = 21;
export const MOUSE_SENS_MIN = 0;
export const MOUSE_SENS_MAX = MOUSE_SENS_STEPS - 1;
export const MOUSE_SENS_DEFAULT = 10;

/**
 * Default horizontal turn scale in DOOM angleTurn units per mouse pixel.
 *
 * Previously 8 (~0.044 deg/px, requiring 8,192 px for a 360° turn).
 * 40 (5x) yields ~0.220 deg/px (~1,638 px for 360°), matching original DOOM's
 * crisp turning responsiveness out of the box.
 */
export const DEFAULT_MOUSE_FACTOR = 40;

/**
 * Original DOOM ratio between horizontal turning (`angleturn -= mousex * 8`)
 * and mouse forward/back movement (`forward += mousey`).
 */
export const MOUSE_FORWARD_DIVISOR = 8;

/** Conversion from 1 DOOM `angleTurn` unit (1/65536 rev) to radians. */
export const ANGLE_TURN_TO_RAD = (2 * Math.PI) / 65536;

/**
 * Maximum vertical mouselook pitch angle (±75°).
 *
 * Wide enough to aim directly at enemies on high ledges or deep pits while
 * staying safely away from ±90° lookAt gimbal lock, upright billboard collapse,
 * and fixed-point slope overflow in P_LineAttack.
 */
export const MAX_PITCH_DEG = 75;
export const MAX_PITCH_RAD = (MAX_PITCH_DEG * Math.PI) / 180;

/** Pointer-lock spike filter threshold (pixels in a single mousemove event). */
export const MOUSE_SPIKE_PX = 200;

export function clampMouseSens(v: number): number {
  const rounded = Math.round(v);
  return rounded < MOUSE_SENS_MIN ? MOUSE_SENS_MIN : rounded > MOUSE_SENS_MAX ? MOUSE_SENS_MAX : rounded;
}

/**
 * Logarithmic sensitivity mapping over slider values 0..20.
 *
 * - slider  0 ->   4.0 (0.1x default, finer than the old default of 8)
 * - slider 10 ->  40.0 (1.0x default, 5x old default — original DOOM feel)
 * - slider 20 -> 400.0 (10.0x default — ultra-fast high sensitivity)
 *
 * Each step multiplies sensitivity by a uniform ~1.259x (+25.9%).
 */
export function mouseSensitivityFactor(sliderValue: number): number {
  const s = clampMouseSens(sliderValue);
  return DEFAULT_MOUSE_FACTOR * Math.pow(10, (s - MOUSE_SENS_DEFAULT) / 10);
}

/** Short label shown next to the sensitivity slider in the Options menu. */
export function mouseSensitivityLabel(sliderValue: number): string {
  const mult = mouseSensitivityFactor(sliderValue) / DEFAULT_MOUSE_FACTOR;
  return `${mult.toFixed(1)}X`;
}

/** Multiplier readout formatted for the web UI controls panel (e.g. "1.0×"). */
export function mouseSensitivityDisplay(sliderValue: number): string {
  const mult = mouseSensitivityFactor(sliderValue) / DEFAULT_MOUSE_FACTOR;
  return `${mult.toFixed(1)}×`;
}

/** Clamp vertical pitch angle to [-MAX_PITCH_RAD, +MAX_PITCH_RAD]. */
export function clampPitch(pitchRad: number): number {
  if (!Number.isFinite(pitchRad)) return 0;
  return pitchRad < -MAX_PITCH_RAD ? -MAX_PITCH_RAD : pitchRad > MAX_PITCH_RAD ? MAX_PITCH_RAD : pitchRad;
}

/**
 * Convert a vertical pitch angle (radians, + = up, - = down) into a DOOM
 * fixed_t vertical slope (`tan(pitch) * FRACUNIT`).
 */
export function pitchToSlope(pitchRad: number): number {
  if (pitchRad === 0) return 0;
  return Math.round(Math.tan(clampPitch(pitchRad)) * FRACUNIT) | 0;
}

export interface MouseTicDelta {
  angleTurn: number;
  forwardMove: number;
  pitchDelta: number;
}

export type MouseYAxisMode = 'move' | 'off' | 'look';

/**
 * Accumulates pointer-lock mouse motion between 35Hz playsim tics and enforces
 * mutual exclusivity between original DOOM forward/back movement and vertical
 * mouselook.
 */
export class MouseControls {
  private _sensitivity = MOUSE_SENS_DEFAULT;
  private _mouseMove = true;
  private _verticalLook = false;
  private _invertY = false;

  private turnAccum = 0;
  private forwardAccum = 0;
  private pitchAccum = 0;

  get sensitivity(): number { return this._sensitivity; }
  get factor(): number { return mouseSensitivityFactor(this._sensitivity); }
  get mouseMove(): boolean { return this._mouseMove; }
  get verticalLook(): boolean { return this._verticalLook; }
  get invertY(): boolean { return this._invertY; }

  get yAxisMode(): MouseYAxisMode {
    if (this._verticalLook) return 'look';
    if (this._mouseMove) return 'move';
    return 'off';
  }

  setSensitivity(v: number): void {
    this._sensitivity = clampMouseSens(v);
  }

  /**
   * Enable/disable original DOOM mouse forward/backward movement.
   * Mutually exclusive with vertical mouselook so pushing the mouse never
   * walks and pitches simultaneously.
   */
  setMouseMove(on: boolean): void {
    this._mouseMove = on;
    if (on) this._verticalLook = false;
    this.forwardAccum = 0;
    this.pitchAccum = 0;
  }

  /**
   * Enable/disable vertical mouselook (pitch up/down).
   * Mutually exclusive with mouse forward/backward movement.
   */
  setVerticalLook(on: boolean): void {
    this._verticalLook = on;
    if (on) this._mouseMove = false;
    this.forwardAccum = 0;
    this.pitchAccum = 0;
  }

  setInvertY(on: boolean): void {
    this._invertY = on;
  }

  /** Accumulate relative mouse movement from a pointer-lock mousemove event. */
  onMouseMove(dx: number, dy: number): void {
    if (Math.abs(dx) > MOUSE_SPIKE_PX || Math.abs(dy) > MOUSE_SPIKE_PX) return;
    const f = this.factor;
    this.turnAccum -= dx * f;

    if (this._verticalLook) {
      // Non-inverted FPS default: pushing mouse forward (dy < 0) looks UP (+pitch).
      const sign = this._invertY ? 1 : -1;
      this.pitchAccum += dy * sign * f * ANGLE_TURN_TO_RAD;
    } else if (this._mouseMove) {
      // Original DOOM: pushing mouse forward (dy < 0) moves forward (+forwardMove).
      this.forwardAccum -= dy * (f / MOUSE_FORWARD_DIVISOR);
    }
  }

  /** Clear any buffered movement (e.g. when entering menus, pausing, or dying). */
  clearAccumulators(): void {
    this.turnAccum = 0;
    this.forwardAccum = 0;
    this.pitchAccum = 0;
  }

  /**
   * Drain accumulated motion for one 35Hz playsim tic.
   *
   * Sub-integer remainders are preserved when unclamped so ultra-low
   * sensitivity stays smooth; clamped spikes reset to zero immediately so the
   * player never coasts after stopping mouse motion.
   */
  drainTic(maxForward: number): MouseTicDelta {
    const rawTurn = Math.round(this.turnAccum) || 0;
    const angleTurn = Math.max(-32768, Math.min(32767, rawTurn)) || 0;
    this.turnAccum = rawTurn === angleTurn ? this.turnAccum - angleTurn : 0;

    let forwardMove = 0;
    if (this._mouseMove) {
      const rawFwd = Math.round(this.forwardAccum) || 0;
      forwardMove = Math.max(-maxForward, Math.min(maxForward, rawFwd)) || 0;
      this.forwardAccum = rawFwd === forwardMove ? this.forwardAccum - forwardMove : 0;
    } else {
      this.forwardAccum = 0;
    }

    const pitchDelta = this._verticalLook ? this.pitchAccum : 0;
    this.pitchAccum = 0;

    return { angleTurn, forwardMove, pitchDelta };
  }
}
