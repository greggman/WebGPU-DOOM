// Automated tests for gameplay input and Alt/Option strafe-on modifier
// (src/g_input.ts InputState + integration with playsim P_MovePlayer).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ANGLE_TURN,
  FORWARD_MOVE,
  InputState,
  MAX_PL_MOVE,
  MOUSE_SPIKE_PX,
  SIDE_MOVE,
  shouldPreventGameKeyDefault,
} from '../src/g_input.js';
import type { TicCmd } from '../src/demo.js';
import { Wad } from '../src/wad.js';
import { G_LoadLevel } from '../src/g_level.js';
import { ANG90, BT_ATTACK, BT_USE, P_MovePlayer } from '../src/p_user.js';
import { FixedMul } from '../src/m_fixed.js';
import { finecosine, finesine } from '../src/tables.js';

const DEFAULT_MOUSE_FACTOR = 8; // options slider default 5 -> (8 * (5 + 1)) / 6

function emptyCmd(): TicCmd {
  return { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 };
}

test('without Alt/Option held, ArrowLeft/ArrowRight turn and mouse movementX turns', () => {
  const input = new InputState();
  const cmd = emptyCmd();

  input.keyDown('ArrowLeft');
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.angleTurn, ANGLE_TURN[2]); // initial slow turn (320)
  assert.strictEqual(cmd.sideMove, 0);

  input.keyUp('ArrowLeft');
  input.keyDown('ArrowRight');
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.angleTurn, -ANGLE_TURN[2]);
  assert.strictEqual(cmd.sideMove, 0);

  input.keyUp('ArrowRight');
  input.addMouseMove(12);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.angleTurn, -96);
  assert.strictEqual(cmd.sideMove, 0);

  // Mouse accumulator drains after each tic.
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.angleTurn, 0);
  assert.strictEqual(cmd.sideMove, 0);
});

for (const modCode of ['AltLeft', 'AltRight'] as const) {
  test(`holding ${modCode} turns ArrowLeft/ArrowRight into strafing instead of turning (walk, Shift-run, alwaysRun)`, () => {
    const input = new InputState();
    const cmd = emptyCmd();

    input.keyDown(modCode);
    assert.strictEqual(input.isStrafeHeld(), true);

    // Default walk strafe speed: SIDE_MOVE[0] = 24
    input.keyDown('ArrowLeft');
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, -SIDE_MOVE[0]);
    assert.strictEqual(cmd.angleTurn, 0);

    input.keyUp('ArrowLeft');
    input.keyDown('ArrowRight');
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, SIDE_MOVE[0]);
    assert.strictEqual(cmd.angleTurn, 0);

    // Holding Shift while Alt-strafing raises speed to SIDE_MOVE[1] = 40
    input.keyDown('ShiftLeft');
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, SIDE_MOVE[1]);
    assert.strictEqual(cmd.angleTurn, 0);
    input.keyUp('ShiftLeft');

    // alwaysRun = true also defaults to SIDE_MOVE[1]
    input.setAlwaysRun(true);
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, SIDE_MOVE[1]);
    assert.strictEqual(cmd.angleTurn, 0);
    input.setAlwaysRun(false);

    // Opposing ArrowLeft + ArrowRight cancel cleanly in strafe mode.
    input.keyDown('ArrowLeft');
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, 0);
    assert.strictEqual(cmd.angleTurn, 0);
  });

  test(`holding ${modCode} turns horizontal mouse movementX into strafing instead of turning`, () => {
    const input = new InputState();
    const cmd = emptyCmd();

    input.keyDown(modCode);

    // Mouse moving right -> positive sideMove (strafe right), zero angleTurn.
    input.addMouseMove(6);
    input.addMouseMove(4); // accumulates across multiple mousemove events in one tic
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, 20); // 10 * (8 / 4) = 20, matching vanilla mousex * 2
    assert.strictEqual(cmd.angleTurn, 0);

    // Mouse moving left -> negative sideMove (strafe left), zero angleTurn.
    input.addMouseMove(-15);
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, -30);
    assert.strictEqual(cmd.angleTurn, 0);

    // Drained on the next tic with no further mouse movement.
    input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
    assert.strictEqual(cmd.sideMove, 0);
    assert.strictEqual(cmd.angleTurn, 0);
  });
}

test('strafe velocity scales with mouse sensitivity and clamps to MAX_PL_MOVE (SR50)', () => {
  const input = new InputState();
  const cmd = emptyCmd();

  input.keyDown('AltLeft');

  // Higher sensitivity (slider 8 -> mouseFactor = 12 -> strafe scale 3)
  input.addMouseMove(10);
  input.buildTicCmd(cmd, false, 12);
  assert.strictEqual(cmd.sideMove, 30);
  assert.strictEqual(cmd.angleTurn, 0);

  // Fast mouse swipe is clamped to [-MAX_PL_MOVE, MAX_PL_MOVE] ([-50, 50])
  input.addMouseMove(100);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.sideMove, MAX_PL_MOVE);
  assert.strictEqual(cmd.angleTurn, 0);

  input.addMouseMove(-100);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.sideMove, -MAX_PL_MOVE);
  assert.strictEqual(cmd.angleTurn, 0);

  // Combined Shift + KeyD (+40) + Alt + ArrowRight (+40) clamps to MAX_PL_MOVE (+50, SR50)
  input.keyDown('ShiftLeft');
  input.keyDown('KeyD');
  input.keyDown('ArrowRight');
  input.keyDown('KeyW');
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.forwardMove, FORWARD_MOVE[1]);
  assert.strictEqual(cmd.sideMove, MAX_PL_MOVE);
  assert.strictEqual(cmd.angleTurn, 0);

  // Cursor warp spikes and non-finite deltas are ignored
  input.keyUp('ShiftLeft');
  input.keyUp('KeyD');
  input.keyUp('ArrowRight');
  input.keyUp('KeyW');
  input.addMouseMove(MOUSE_SPIKE_PX + 1);
  input.addMouseMove(Number.NaN);
  input.addMouseMove(Number.POSITIVE_INFINITY);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.sideMove, 0);
  assert.strictEqual(cmd.angleTurn, 0);
});

test('releasing Alt/Option on keyup or blur cleanly exits strafe mode without sticking', () => {
  const input = new InputState();
  const cmd = emptyCmd();

  // Hold both AltLeft and AltRight; releasing only AltLeft keeps strafe active.
  input.keyDown('AltLeft');
  input.keyDown('AltRight');
  input.keyDown('ArrowRight');
  input.keyUp('AltLeft');
  assert.strictEqual(input.isStrafeHeld(), true);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.sideMove, SIDE_MOVE[0]);
  assert.strictEqual(cmd.angleTurn, 0);

  // Releasing AltRight immediately restores normal turning while ArrowRight is still held.
  input.keyUp('AltRight');
  assert.strictEqual(input.isStrafeHeld(), false);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.sideMove, 0);
  assert.strictEqual(cmd.angleTurn, -ANGLE_TURN[2]);

  // Mouse also immediately returns to turning after Alt release.
  input.keyUp('ArrowRight');
  input.addMouseMove(10);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.sideMove, 0);
  assert.strictEqual(cmd.angleTurn, -80);

  // Window blur / hidden tab (clearHeld) clears Alt, movement keys, mouse buttons, and mouseRawX.
  input.keyDown('AltLeft');
  input.keyDown('ArrowLeft');
  input.keyDown('KeyW');
  input.setMouseButton(0, true);
  input.setMouseButton(2, true);
  input.addMouseMove(25);
  input.clearHeld();

  assert.strictEqual(input.isStrafeHeld(), false);
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.deepStrictEqual(cmd, { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 });

  // Pointer-lock exit (clearMouse) clears mouse buttons/motion without dropping keyboard state.
  input.keyDown('AltLeft');
  input.keyDown('ArrowRight');
  input.setMouseButton(0, true);
  input.addMouseMove(20);
  input.clearMouse();
  input.buildTicCmd(cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(cmd.sideMove, SIDE_MOVE[0]);
  assert.strictEqual(cmd.angleTurn, 0);
  assert.strictEqual(cmd.buttons & BT_ATTACK, 0);
});

test('shouldPreventGameKeyDefault blocks browser menu/navigation shortcuts while preserving Cmd/Ctrl shortcuts', () => {
  // AltLeft / AltRight preventDefault on both keydown and keyup (stops menu bar focus).
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'AltLeft', altKey: true }, 'keydown'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'AltRight', altKey: true }, 'keydown'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'AltLeft', altKey: false }, 'keyup'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'AltRight', altKey: false }, 'keyup'), true);

  // Alt+ArrowLeft / Alt+ArrowRight prevented (stops browser Back/Forward).
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'ArrowLeft', altKey: true }, 'keydown'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'ArrowRight', altKey: true }, 'keydown'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'ArrowUp', altKey: true }, 'keydown'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'ArrowDown', altKey: true }, 'keydown'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'Space', altKey: true }, 'keydown'), true);

  // Alt+WASD/E prevented (stops Windows Alt+D address bar, Alt+E chrome menu, macOS Option dead keys).
  for (const code of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE']) {
    assert.strictEqual(shouldPreventGameKeyDefault({ code, altKey: true }, 'keydown'), true);
    assert.strictEqual(shouldPreventGameKeyDefault({ code, altKey: false }, 'keydown'), false);
  }

  // Strafe-firing: LCtrl (Fire) + Alt + ArrowRight still prevents Alt/Arrow defaults.
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'AltLeft', altKey: true, ctrlKey: true }, 'keydown'), true);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'ArrowRight', altKey: true, ctrlKey: true }, 'keydown'), true);

  // Browser Cmd (macOS) and Ctrl+letter shortcuts are NOT blocked.
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'KeyR', metaKey: true }, 'keydown'), false);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'KeyI', metaKey: true, altKey: true }, 'keydown'), false);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'ArrowLeft', metaKey: true }, 'keydown'), false);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'AltLeft', metaKey: true }, 'keydown'), false);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'KeyW', ctrlKey: true }, 'keydown'), false);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'KeyD', ctrlKey: true, altKey: true }, 'keydown'), false);
  assert.strictEqual(shouldPreventGameKeyDefault({ code: 'KeyE', ctrlKey: true, altKey: true }, 'keydown'), false);
});

test('playsim integration: P_MovePlayer applies lateral strafe momentum with unchanged angle when Alt is held', () => {
  const buf = readFileSync('./doom1.wad');
  const wad = new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  const mo = player.mo!;
  const input = new InputState();

  // Face due North (ANG90): right is +X (East), left is -X (West).
  const resetPose = (): void => {
    mo.angle = ANG90;
    mo.momx = 0;
    mo.momy = 0;
    mo.z = mo.floorZ;
  };

  // 1. AltLeft + ArrowRight -> positive momx (strafe right), unchanged angle.
  // Note: DOOM's finesine[0] is evaluated at half-bin center (25), not 0, so
  // compare against the exact LUT thrust for angle (ANG90 - ANG90) = 0.
  resetPose();
  input.keyDown('AltLeft');
  input.keyDown('ArrowRight');
  input.buildTicCmd(player.cmd, false, DEFAULT_MOUSE_FACTOR);
  P_MovePlayer(player);
  assert.strictEqual(mo.angle, ANG90);
  assert.strictEqual(mo.momx, FixedMul(SIDE_MOVE[0] * 2048, finecosine[0]));
  assert.strictEqual(mo.momy, FixedMul(SIDE_MOVE[0] * 2048, finesine[0]));
  assert.ok(mo.momx > 0, `expected positive momx when strafing right, got ${mo.momx}`);

  // 2. AltRight + ArrowLeft -> negative momx (strafe left), unchanged angle.
  resetPose();
  input.clearHeld();
  input.keyDown('AltRight');
  input.keyDown('ArrowLeft');
  input.buildTicCmd(player.cmd, false, DEFAULT_MOUSE_FACTOR);
  P_MovePlayer(player);
  assert.strictEqual(mo.angle, ANG90);
  assert.strictEqual(mo.momx, FixedMul(-SIDE_MOVE[0] * 2048, finecosine[0]));
  assert.strictEqual(mo.momy, FixedMul(-SIDE_MOVE[0] * 2048, finesine[0]));
  assert.ok(mo.momx < 0, `expected negative momx when strafing left, got ${mo.momx}`);

  // 3. AltLeft + mouse movementX (+15) -> positive momx (strafe right), unchanged angle.
  resetPose();
  input.clearHeld();
  input.keyDown('AltLeft');
  input.addMouseMove(15);
  input.buildTicCmd(player.cmd, false, DEFAULT_MOUSE_FACTOR);
  P_MovePlayer(player);
  assert.strictEqual(mo.angle, ANG90);
  assert.strictEqual(mo.momx, FixedMul(30 * 2048, finecosine[0]));
  assert.strictEqual(mo.momy, FixedMul(30 * 2048, finesine[0]));
  assert.ok(mo.momx > 0, `expected positive momx from mouse strafe right, got ${mo.momx}`);

  // 4. AltLeft + mouse movementX (-15) -> negative momx (strafe left), unchanged angle.
  resetPose();
  input.addMouseMove(-15);
  input.buildTicCmd(player.cmd, false, DEFAULT_MOUSE_FACTOR);
  P_MovePlayer(player);
  assert.strictEqual(mo.angle, ANG90);
  assert.strictEqual(mo.momx, FixedMul(-30 * 2048, finecosine[0]));
  assert.strictEqual(mo.momy, FixedMul(-30 * 2048, finesine[0]));
  assert.ok(mo.momx < 0, `expected negative momx from mouse strafe left, got ${mo.momx}`);

  // 5. After AltLeft release: ArrowRight and mouse movementX turn angle with zero lateral momentum.
  resetPose();
  input.keyUp('AltLeft');
  input.keyDown('ArrowRight');
  input.buildTicCmd(player.cmd, false, DEFAULT_MOUSE_FACTOR);
  P_MovePlayer(player);
  assert.ok(mo.angle < ANG90, `expected clockwise turn (angle < ANG90), got ${mo.angle}`);
  assert.strictEqual(mo.momx, 0);
  assert.strictEqual(mo.momy, 0);

  resetPose();
  input.keyUp('ArrowRight');
  input.addMouseMove(15);
  input.buildTicCmd(player.cmd, false, DEFAULT_MOUSE_FACTOR);
  P_MovePlayer(player);
  assert.ok(mo.angle < ANG90, `expected clockwise mouse turn (angle < ANG90), got ${mo.angle}`);
  assert.strictEqual(mo.momx, 0);
  assert.strictEqual(mo.momy, 0);

  // 6. Action buttons (BT_USE, BT_ATTACK) still work while strafing with Alt/Option.
  input.keyDown('AltLeft');
  input.keyDown('KeyE');
  input.keyDown('ControlLeft');
  input.buildTicCmd(player.cmd, false, DEFAULT_MOUSE_FACTOR);
  assert.strictEqual(player.cmd.buttons, BT_USE | BT_ATTACK);
});
