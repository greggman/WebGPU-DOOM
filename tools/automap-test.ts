// Automated unit & WAD-integration tests for the automap (src/am_map.ts, src/automap.ts).
// Run via: npm run test:automap

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AM_COLORS,
  ML_DONTDRAW,
  ML_MAPPED,
  ML_SECRET,
  STBAR_TOP_NDC,
  automapLumps,
  classifyAutomapLine,
  clipSegmentNDC,
  createAutomapCore,
  levelTitle,
} from '../src/am_map.js';
import { AM_Reveal, createAutomap } from '../src/automap.js';
import { createAutomap as createWebGL2Automap } from '../src/webgl2/automap.js';
import { MT, S } from '../src/info.js';
import { FRACUNIT } from '../src/m_fixed.js';
import type { PLine, PMobj, PSector } from '../src/p_local.js';
import { SlopeType } from '../src/p_local.js';
import type { IndexedImage } from '../src/patch.js';
import { Wad } from '../src/wad.js';
import { G_LoadLevel } from '../src/g_level.js';

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
}

function makeSector(floorHeight: number, ceilingHeight: number): PSector {
  return {
    floorHeight: floorHeight * FRACUNIT,
    ceilingHeight: ceilingHeight * FRACUNIT,
    floorPic: 'FLOOR0_1',
    ceilingPic: 'CEIL1_1',
    lightLevel: 160,
    special: 0,
    tag: 0,
    index: 0,
    thingList: null,
    specialData: null,
    soundX: 0,
    soundY: 0,
    soundTarget: null,
    soundTraversed: 0,
    validCount: 0,
    blockBox: [0, 0, 0, 0],
    lineIndices: [],
  };
}

function makeLine(opts: {
  x1?: number; y1?: number; x2?: number; y2?: number;
  flags?: number; special?: number; seen?: boolean;
  front?: PSector | null; back?: PSector | null;
}): PLine {
  const v1x = (opts.x1 ?? 0) * FRACUNIT;
  const v1y = (opts.y1 ?? 0) * FRACUNIT;
  const v2x = (opts.x2 ?? 100) * FRACUNIT;
  const v2y = (opts.y2 ?? 0) * FRACUNIT;
  return {
    index: 0,
    v1x, v1y, v2x, v2y,
    dx: v2x - v1x,
    dy: v2y - v1y,
    flags: opts.flags ?? 0,
    special: opts.special ?? 0,
    tag: 0,
    sideNum: [0, opts.back ? 1 : -1],
    bbox: [Math.max(v1y, v2y), Math.min(v1y, v2y), Math.min(v1x, v2x), Math.max(v1x, v2x)],
    slopeType: SlopeType.Horizontal,
    frontSector: opts.front === undefined ? makeSector(0, 128) : opts.front,
    backSector: opts.back === undefined ? null : opts.back,
    validCount: 0,
    seen: opts.seen ?? false,
  };
}

function makeMobj(opts: {
  x?: number; y?: number; angleDeg?: number;
  type?: number; state?: number; isPlayer?: boolean;
} = {}): PMobj {
  return {
    x: (opts.x ?? 0) * FRACUNIT,
    y: (opts.y ?? 0) * FRACUNIT,
    z: 0,
    angle: Math.round(((opts.angleDeg ?? 0) / 360) * 4294967296) >>> 0,
    momx: 0, momy: 0, momz: 0,
    radius: 16 * FRACUNIT, height: 56 * FRACUNIT,
    floorZ: 0, ceilingZ: 128 * FRACUNIT,
    type: opts.type ?? MT.MT_TROOP,
    state: opts.state ?? 1,
    tics: 10, sprite: 0, frame: 0, flags: 0, health: 100,
    subSector: 0,
    player: opts.isPlayer ? ({} as PMobj['player']) : null,
    removed: false,
    target: null, tracer: null, lastLook: 0, reactionTime: 0, threshold: 0,
    moveDir: 0, moveCount: 0,
    bnext: null, bprev: null, snext: null, sprev: null,
    sector: null, blockIndex: 0,
  };
}

function makeFakePatchMap(): Map<string, IndexedImage> {
  const m = new Map<string, IndexedImage>();
  for (let c = 33; c <= 95; c++) {
    m.set(`STCFN${String(c).padStart(3, '0')}`, { width: 7, height: 7, leftOffset: 0, topOffset: 0, data: new Uint8Array(0) });
  }
  for (let i = 0; i < 10; i++) {
    m.set(`AMMNUM${i}`, { width: 3, height: 5, leftOffset: -1, topOffset: 0, data: new Uint8Array(0) });
  }
  return m;
}

function extractSegments(data: Float32Array, vertexCount: number): Array<{
  x0: number; y0: number; x1: number; y1: number; r: number; g: number; b: number;
}> {
  const out = [];
  for (let i = 0; i + 1 < vertexCount; i += 2) {
    const o = i * 5;
    out.push({
      x0: data[o], y0: data[o + 1],
      r: data[o + 2], g: data[o + 3], b: data[o + 4],
      x1: data[o + 5], y1: data[o + 6],
    });
  }
  return out;
}

function colorMatches(seg: { r: number; g: number; b: number }, c: readonly [number, number, number]): boolean {
  return Math.abs(seg.r - c[0]) < 1e-4 && Math.abs(seg.g - c[1]) < 1e-4 && Math.abs(seg.b - c[2]) < 1e-4;
}

console.log('Running automap unit tests...');

test('ML_SECRET disguises secret doors as solid red walls', () => {
  const front = makeSector(0, 128);
  const backDoor = makeSector(0, 0); // closed door: ceiling diff
  const backFloor = makeSector(32, 128); // floor step
  const secretDoor = makeLine({ seen: true, flags: ML_SECRET, front, back: backDoor });
  const secretFloor = makeLine({ seen: true, flags: ML_SECRET, front, back: backFloor });
  const normalDoor = makeLine({ seen: true, flags: 0, front, back: backDoor });

  assert.deepEqual(classifyAutomapLine(secretDoor, false, 0), AM_COLORS.WALL);
  assert.deepEqual(classifyAutomapLine(secretFloor, false, 0), AM_COLORS.WALL);
  assert.deepEqual(classifyAutomapLine(secretDoor, true, 0), AM_COLORS.WALL);
  assert.deepEqual(classifyAutomapLine(secretDoor, false, 1), AM_COLORS.WALL);
  assert.deepEqual(classifyAutomapLine(normalDoor, false, 0), AM_COLORS.CEIL_DIFF);
});

test('equal-height 2-sided lines are hidden without iddt and shown grey with iddt', () => {
  const s1 = makeSector(0, 128);
  const s2 = makeSector(0, 128); // equal floor & ceiling (light gradient / tripwire)
  const tripwire = makeLine({ seen: true, front: s1, back: s2 });

  assert.equal(classifyAutomapLine(tripwire, false, 0), null);
  assert.equal(classifyAutomapLine(tripwire, true, 0), null);
  assert.deepEqual(classifyAutomapLine(tripwire, false, 1), AM_COLORS.TWO_SIDED);
  assert.deepEqual(classifyAutomapLine(tripwire, false, 2), AM_COLORS.TWO_SIDED);
});

test('pw_allmap renders unvisited lines grey and still hides ML_DONTDRAW', () => {
  const front = makeSector(0, 128);
  const back = makeSector(24, 128);
  const unseenWall = makeLine({ seen: false, front, back: null });
  const unseenStep = makeLine({ seen: false, front, back });
  const seenStep = makeLine({ seen: true, front, back });
  const preMapped = makeLine({ seen: false, flags: ML_MAPPED, front, back });
  const hiddenUnseen = makeLine({ seen: false, flags: ML_DONTDRAW, front, back: null });
  const hiddenSeen = makeLine({ seen: true, flags: ML_DONTDRAW, front, back: null });

  // Normal play without allmap
  assert.equal(classifyAutomapLine(unseenWall, false, 0), null);
  assert.equal(classifyAutomapLine(hiddenSeen, false, 0), null);
  assert.deepEqual(classifyAutomapLine(preMapped, false, 0), AM_COLORS.FLOOR_DIFF);

  // Computer Area Map (pw_allmap): unvisited = grey, visited = real color, ML_DONTDRAW = STILL hidden!
  assert.deepEqual(classifyAutomapLine(unseenWall, true, 0), AM_COLORS.UNSEEN);
  assert.deepEqual(classifyAutomapLine(unseenStep, true, 0), AM_COLORS.UNSEEN);
  assert.deepEqual(classifyAutomapLine(seenStep, true, 0), AM_COLORS.FLOOR_DIFF);
  assert.equal(classifyAutomapLine(hiddenUnseen, true, 0), null);
  assert.equal(classifyAutomapLine(hiddenSeen, true, 0), null);

  // iddt overrides ML_DONTDRAW and renders unseen lines in full color
  assert.deepEqual(classifyAutomapLine(hiddenUnseen, false, 1), AM_COLORS.WALL);
  assert.deepEqual(classifyAutomapLine(unseenStep, false, 1), AM_COLORS.FLOOR_DIFF);
});

test('iddt is ignored when automap is closed and cycles 0->1->2->0 when open', () => {
  const am = createAutomapCore();
  assert.equal(am.active, false);
  assert.equal(am.cheatCycle(), false);
  assert.equal(am.reveal, 0);

  am.toggle();
  assert.equal(am.active, true);
  assert.equal(am.cheatCycle(), true); assert.equal(am.reveal, 1);
  assert.equal(am.cheatCycle(), true); assert.equal(am.reveal, 2);
  assert.equal(am.cheatCycle(), true); assert.equal(am.reveal, 0);
});

test('iddt level 2 draws oriented directional triangles and skips player, MT_TELEPORTMAN, S_NULL', () => {
  const am = createAutomapCore();
  const box = [
    makeLine({ x1: -500, y1: -500, x2: 500, y2: -500, seen: true }),
    makeLine({ x1: 500, y1: -500, x2: 500, y2: 500, seen: true }),
  ];
  const player = makeMobj({ x: 0, y: 0, angleDeg: 0, type: MT.MT_PLAYER, isPlayer: true });
  const impNorth = makeMobj({ x: 100, y: 0, angleDeg: 90, type: MT.MT_TROOP, state: 10 });
  const teleportDst = makeMobj({ x: -100, y: 0, angleDeg: 0, type: MT.MT_TELEPORTMAN, state: 10 });
  const nullState = makeMobj({ x: 0, y: 100, angleDeg: 0, type: MT.MT_TROOP, state: S.S_NULL });

  am.toggle();
  am.cheatCycle(); // 1
  am.cheatCycle(); // 2
  am.prepare(box, player, [player, impNorth, teleportDst, nullState], 1.0, false, false);

  const segs = extractSegments(am.data, am.vertexCount);
  const thingSegs = segs.filter((s) => colorMatches(s, AM_COLORS.THING));
  // Exactly 1 valid thing (impNorth) => 3 triangle edges!
  assert.equal(thingSegs.length, 3);
  // Tip of north-facing (90 deg) triangle should have the maximum Y among its vertices
  const ys = thingSegs.flatMap((s) => [s.y0, s.y1]);
  const maxY = Math.max(...ys);
  const minY = Math.min(...ys);
  assert.ok(maxY > 0 && minY < 0, 'north-facing triangle should point +Y above center');
  // Tip should be near x = impNorth.x * zoom (horizontal symmetry around impNorth)
  const expectedX = 100 * am.zoom;
  const tipVerts = thingSegs.flatMap((s) => [[s.x0, s.y0], [s.x1, s.y1]]).filter(([, y]) => Math.abs(y - maxY) < 1e-5);
  assert.ok(tipVerts.length >= 2);
  for (const [x] of tipVerts) assert.ok(Math.abs(x - expectedX) < 1e-4);
});

test('zoom clamping prevents Infinity/0 and smooth held zoom + 0 full-map toggle work', () => {
  const am = createAutomapCore();
  const lines = [
    makeLine({ x1: -1000, y1: -800, x2: 2000, y2: 1200, seen: true }),
  ];
  const player = makeMobj({ x: 0, y: 0, isPlayer: true });
  am.toggle();
  am.prepare(lines, player, [], 1.5, false, true);

  // Hold zoom in for 500 tics -> clamps at maxZoom, finite
  assert.equal(am.key('Equal', true), true);
  for (let i = 0; i < 500; i++) am.tick();
  am.key('Equal', false);
  assert.ok(Number.isFinite(am.zoom));
  assert.ok(Math.abs(am.zoom - am.maxZoom) < 1e-9);

  // Hold zoom out for 500 tics -> clamps at minZoom, positive
  assert.equal(am.key('Minus', true), true);
  for (let i = 0; i < 500; i++) am.tick();
  am.key('Minus', false);
  assert.ok(am.zoom > 0);
  assert.ok(Math.abs(am.zoom - am.minZoom) < 1e-9);

  // Zoom to middle, toggle 0 (full map) -> minZoom & level midpoint, toggle 0 again -> restored
  am.key('Equal', true);
  for (let i = 0; i < 30; i++) am.tick();
  am.key('Equal', false);
  const midZoom = am.zoom;
  assert.ok(midZoom > am.minZoom);

  assert.equal(am.key('Digit0', true), true);
  assert.equal(am.bigState, true);
  am.prepare(lines, player, [], 1.5, false, true);
  assert.ok(Math.abs(am.zoom - am.minZoom) < 1e-9);
  assert.ok(Math.abs(am.centerX - 500) < 1e-4);
  assert.ok(Math.abs(am.centerY - 200) < 1e-4);

  assert.equal(am.key('Digit0', true), true);
  assert.equal(am.bigState, false);
  assert.ok(Math.abs(am.zoom - midZoom) < 1e-9);
});

test('follow mode (F) and arrow-key panning with HUD messages', () => {
  const am = createAutomapCore();
  const lines = [makeLine({ x1: -1000, y1: -1000, x2: 1000, y2: 1000, seen: true })];
  const player = makeMobj({ x: 100, y: 200, isPlayer: true });
  am.toggle();
  am.prepare(lines, player, [], 1.0, false, true);

  // Follow mode ON by default: arrows not consumed, center tracks player
  assert.equal(am.followMode, true);
  assert.equal(am.key('ArrowRight', true), false);
  assert.equal(am.centerX, 100);
  assert.equal(am.centerY, 200);

  // Toggle Follow OFF
  assert.equal(am.key('KeyF', true), true);
  assert.equal(am.followMode, false);
  assert.equal(am.consumeMessage(), 'Follow Mode OFF');

  // Pan right & up
  assert.equal(am.key('ArrowRight', true), true);
  for (let i = 0; i < 5; i++) am.tick();
  am.key('ArrowRight', false);
  const pannedX = am.centerX;
  assert.ok(pannedX > 100);

  // Player moving does NOT pull center while followMode is off
  player.x = -500 * FRACUNIT;
  am.prepare(lines, player, [], 1.0, false, true);
  assert.equal(am.centerX, pannedX);

  // Crosshair emitted when followMode is off
  const segsOff = extractSegments(am.data, am.vertexCount);
  assert.ok(segsOff.some((s) => colorMatches(s, AM_COLORS.CROSSHAIR)));

  // Toggle Follow ON -> snaps back to player
  assert.equal(am.key('KeyF', true), true);
  assert.equal(am.followMode, true);
  assert.equal(am.consumeMessage(), 'Follow Mode ON');
  am.prepare(lines, player, [], 1.0, false, true);
  assert.equal(am.centerX, -500);
});

test('grid toggle (G) emits grid lines and HUD messages', () => {
  const am = createAutomapCore();
  const lines = [makeLine({ x1: -512, y1: -512, x2: 512, y2: 512, seen: true })];
  const player = makeMobj({ x: 0, y: 0, isPlayer: true });
  am.toggle();
  am.prepare(lines, player, [], 1.5, false, true);
  const withoutGrid = extractSegments(am.data, am.vertexCount).filter((s) => colorMatches(s, AM_COLORS.GRID));
  assert.equal(withoutGrid.length, 0);

  assert.equal(am.key('KeyG', true), true);
  assert.equal(am.grid, true);
  assert.equal(am.consumeMessage(), 'Grid ON');
  am.prepare(lines, player, [], 1.5, false, true);
  const withGrid = extractSegments(am.data, am.vertexCount).filter((s) => colorMatches(s, AM_COLORS.GRID));
  assert.ok(withGrid.length > 4);

  assert.equal(am.key('KeyG', true), true);
  assert.equal(am.grid, false);
  assert.equal(am.consumeMessage(), 'Grid OFF');
});

test('marks (M/C), AMMNUM0..9 quads, and level title above STBAR', () => {
  const am = createAutomapCore();
  const patches = makeFakePatchMap();
  const lines = [makeLine({ x1: -500, y1: -500, x2: 500, y2: 500, seen: true })];
  const player = makeMobj({ x: 0, y: 0, isPlayer: true });

  assert.deepEqual(automapLumps(), [
    'AMMNUM0', 'AMMNUM1', 'AMMNUM2', 'AMMNUM3', 'AMMNUM4',
    'AMMNUM5', 'AMMNUM6', 'AMMNUM7', 'AMMNUM8', 'AMMNUM9',
  ]);
  assert.equal(levelTitle('E1M1'), 'E1M1: Hangar');
  assert.equal(levelTitle('E1M2'), 'E1M2: Nuclear Plant');
  assert.equal(levelTitle('E1M9'), 'E1M9: Military Base');

  am.toggle();
  am.prepare(lines, player, [], 1.5, false, true);

  // Drop 11 marks -> wraps 0..9 back to 0
  for (let i = 0; i < 11; i++) {
    assert.equal(am.key('KeyM', true), true);
    assert.equal(am.consumeMessage(), `Marked Spot ${i % 10}`);
  }
  assert.equal(am.marks.filter(Boolean).length, 10);

  const quads = am.hudQuads(patches, 'E1M1', true);
  const markQuads = quads.filter((q) => q.name.startsWith('AMMNUM'));
  assert.equal(markQuads.length, 10);
  for (const mq of markQuads) {
    assert.ok(mq.y >= 0 && mq.y < 168, `mark quad y=${mq.y} must be above STBAR`);
  }
  // Level title quads sit at y = 167 - 7 = 160 above STBAR
  const titleQuads = quads.filter((q) => q.name.startsWith('STCFN'));
  assert.ok(titleQuads.length >= 10);
  assert.ok(titleQuads.every((q) => q.y === 160));
  assert.equal(titleQuads[0].x, 0);

  // Status bar hidden -> title moves to y = 199 - 7 = 192
  const quadsNoBar = am.hudQuads(patches, 'E1M1', false);
  const titleNoBar = quadsNoBar.filter((q) => q.name.startsWith('STCFN'));
  assert.ok(titleNoBar.every((q) => q.y === 192));

  // Clear marks
  assert.equal(am.key('KeyC', true), true);
  assert.equal(am.consumeMessage(), 'All Marks Cleared');
  assert.equal(am.marks.filter(Boolean).length, 0);
});

test('viewport centering and clipping keep all vertices above STBAR when visible', () => {
  const am = createAutomapCore();
  // Huge vertical line extending way below the player
  const lines = [
    makeLine({ x1: 0, y1: -5000, x2: 0, y2: 5000, seen: true }),
    makeLine({ x1: -5000, y1: -5000, x2: 5000, y2: 5000, seen: true }),
  ];
  const player = makeMobj({ x: 0, y: 0, angleDeg: 0, isPlayer: true });
  am.toggle();
  am.prepare(lines, player, [], 1.5, false, true);

  const segs = extractSegments(am.data, am.vertexCount);
  assert.ok(segs.length > 0);
  for (const s of segs) {
    assert.ok(s.y0 >= STBAR_TOP_NDC - 1e-5, `vertex y0=${s.y0} dipped below STBAR_TOP_NDC`);
    assert.ok(s.y1 >= STBAR_TOP_NDC - 1e-5, `vertex y1=${s.y1} dipped below STBAR_TOP_NDC`);
  }

  // Player arrow should be centered vertically at +0.16 (midpoint of -0.68..+1.0)
  const arrowSegs = segs.filter((s) => colorMatches(s, AM_COLORS.PLAYER));
  assert.equal(arrowSegs.length, 7);
  const avgY = arrowSegs.reduce((acc, s) => acc + (s.y0 + s.y1) * 0.5, 0) / arrowSegs.length;
  assert.ok(Math.abs(avgY - 0.16) < 0.01, `expected player arrow centered around +0.16, got ${avgY}`);

  // With statusBarVisible = false, player arrow centers at 0.0
  am.prepare(lines, player, [], 1.5, false, false);
  const arrowNoBar = extractSegments(am.data, am.vertexCount).filter((s) => colorMatches(s, AM_COLORS.PLAYER));
  const avgYNoBar = arrowNoBar.reduce((acc, s) => acc + (s.y0 + s.y1) * 0.5, 0) / arrowNoBar.length;
  assert.ok(Math.abs(avgYNoBar) < 0.01, `expected player arrow centered around 0.0, got ${avgYNoBar}`);
});

test('clipSegmentNDC clips lines accurately', () => {
  const c = clipSegmentNDC(-2, 0, 2, 0, -1, 1, -0.68, 1);
  assert.deepEqual(c, [-1, 0, 1, 0]);
  assert.equal(clipSegmentNDC(-2, -0.9, 2, -0.9, -1, 1, -0.68, 1), null);
});

test('AM_Stop and resetLevel close automap and clear level-scoped state', () => {
  const am = createAutomapCore();
  const lines = [makeLine({ x1: -500, y1: -500, x2: 500, y2: 500, seen: true })];
  const player = makeMobj({ x: 0, y: 0, isPlayer: true });
  am.toggle();
  am.prepare(lines, player, [], 1.5, false, true);
  am.key('KeyM', true);
  am.key('KeyG', true);
  am.key('KeyF', true);
  am.key('Equal', true);
  am.cheatCycle();
  assert.equal(am.active, true);
  assert.equal(am.reveal, 1);
  assert.equal(am.marks.filter(Boolean).length, 1);

  const zoomBeforeStop = am.zoom;
  am.stop();
  assert.equal(am.active, false);
  am.tick(); // held zoom key was cleared by stop()
  assert.equal(am.zoom, zoomBeforeStop);

  am.toggle();
  am.resetLevel();
  assert.equal(am.active, false);
  assert.equal(am.reveal, 0);
  assert.equal(am.marks.filter(Boolean).length, 0);
  // User toggles persist across level changes (matching vanilla am_map.c)
  assert.equal(am.grid, true);
  assert.equal(am.followMode, false);
});

test('real doom1.wad E1M1 & E1M4 secret doors, ML_DONTDRAW, and AM_Reveal', () => {
  const raw = readFileSync('doom1.wad');
  const wad = new Wad(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));

  const e1m1 = G_LoadLevel(wad, 'E1M1', 2);
  assert.ok(e1m1.player.mo);
  AM_Reveal(e1m1.player.mo);
  const revealedCount = e1m1.sim.lines.filter((l) => l.seen).length;
  assert.ok(revealedCount >= 10, `expected AM_Reveal to mark starting room lines, got ${revealedCount}`);

  // E1M1 ML_DONTDRAW lines (e.g., 130, 131, 132 left sky backdrop) stay hidden with pw_allmap
  for (const idx of [130, 131, 132, 193, 194, 195, 250, 252]) {
    const ld = e1m1.sim.lines[idx];
    assert.ok((ld.flags & ML_DONTDRAW) !== 0, `expected E1M1 line ${idx} to carry ML_DONTDRAW`);
    assert.equal(classifyAutomapLine(ld, true, 0), null, `E1M1 line ${idx} must stay hidden with pw_allmap`);
    assert.notEqual(classifyAutomapLine(ld, false, 1), null, `E1M1 line ${idx} should show under iddt`);
  }
  // E1M1 secret door (247) disguises as red once seen
  const e1m1Secret = e1m1.sim.lines[247];
  assert.ok((e1m1Secret.flags & ML_SECRET) !== 0);
  e1m1Secret.seen = true;
  assert.deepEqual(classifyAutomapLine(e1m1Secret, false, 0), AM_COLORS.WALL);

  // E1M4 secret door (448) right in starting hall disguises as solid red, and
  // its interior closed-door jamb (444) is NOT leaked by corner-grazing AM_Reveal rays.
  const e1m4 = G_LoadLevel(wad, 'E1M4', 2);
  assert.ok(e1m4.player.mo);
  AM_Reveal(e1m4.player.mo);
  const e1m4Secret = e1m4.sim.lines[448];
  assert.ok((e1m4Secret.flags & ML_SECRET) !== 0);
  e1m4Secret.seen = true;
  assert.deepEqual(classifyAutomapLine(e1m4Secret, false, 0), AM_COLORS.WALL);
  assert.equal(e1m4.sim.lines[444].seen, false, 'interior closed secret-door jamb must not be revealed');
});

test('WebGPU createAutomap builds 1-target plain pipeline and 3-target MRT post-process pipelines', () => {
  (globalThis as Record<string, unknown>).GPUBufferUsage = { VERTEX: 0x20, COPY_DST: 0x8 };
  const pipelines: GPURenderPipelineDescriptor[] = [];
  const draws: number[] = [];
  const fakeDevice = {
    createShaderModule: ({ code }: { code: string }) => ({ code }),
    createRenderPipeline: (desc: GPURenderPipelineDescriptor) => {
      pipelines.push(desc);
      return { label: desc.label };
    },
    createBuffer: () => ({}),
    queue: { writeBuffer: () => {} },
  } as unknown as GPUDevice;

  // Plain mode (1 target)
  const plain = createAutomap(fakeDevice, 'bgra8unorm');
  assert.equal(pipelines.length, 1);
  assert.deepEqual(pipelines[0].fragment?.targets, [{ format: 'bgra8unorm' }]);

  // Post-process MRT mode (3 targets + backdrop pipeline)
  pipelines.length = 0;
  const mrt = createAutomap(fakeDevice, 'bgra8unorm', 'rgba16float');
  assert.equal(pipelines.length, 2);
  assert.deepEqual(pipelines[0].fragment?.targets, [
    { format: 'bgra8unorm' },
    { format: 'rgba16float' },
    { format: 'rgba16uint' },
  ]);
  assert.deepEqual(pipelines[1].fragment?.targets, [
    { format: 'bgra8unorm' },
    { format: 'rgba16float' },
    { format: 'rgba16uint' },
  ]);

  // Drawing in MRT mode issues backdrop triangle (3 verts) + lines
  mrt.toggle();
  mrt.prepare([makeLine({ x1: 0, y1: 0, x2: 50, y2: 0, seen: true })], makeMobj({ isPlayer: true }), [], 1.5, false, true);
  const fakePass = {
    setPipeline: () => {},
    setVertexBuffer: () => {},
    draw: (n: number) => draws.push(n),
  } as unknown as GPURenderPassEncoder;
  mrt.draw(fakePass);
  assert.equal(draws[0], 3, 'backdrop triangle draw');
  assert.ok(draws[1] > 0, 'automap line draw');
  void plain;
});

test('WebGL2 createAutomap declares 3 MRT outputs and clears G-buffer targets in post-process mode', () => {
  const shaders: string[] = [];
  const clears: Array<[string, number]> = [];
  const fakeGl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    FLOAT: 0x1406,
    DYNAMIC_DRAW: 0x88e8,
    DEPTH_TEST: 0x0b71,
    BLEND: 0x0be2,
    COLOR: 0x1800,
    LINES: 0x0001,
    createShader: () => ({}),
    shaderSource: (_s: unknown, src: string) => shaders.push(src),
    compileShader: () => {},
    getShaderParameter: () => true,
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    deleteShader: () => {},
    createVertexArray: () => ({}),
    createBuffer: () => ({}),
    bindVertexArray: () => {},
    bindBuffer: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    bufferData: () => {},
    disable: () => {},
    useProgram: () => {},
    drawArrays: () => {},
    clearBufferfv: (_buf: number, idx: number) => clears.push(['fv', idx]),
    clearBufferuiv: (_buf: number, idx: number) => clears.push(['uiv', idx]),
  } as unknown as WebGL2RenderingContext;

  const plainGl = createWebGL2Automap(fakeGl, false);
  const plainFs = shaders[shaders.length - 1];
  assert.ok(plainFs.includes('out vec4 fragColor;') && !plainFs.includes('o_nd'));

  const mrtGl = createWebGL2Automap(fakeGl, true);
  const mrtFs = shaders[shaders.length - 1];
  assert.ok(mrtFs.includes('layout(location=0) out vec4 fragColor;'));
  assert.ok(mrtFs.includes('layout(location=1) out vec4 o_nd;'));
  assert.ok(mrtFs.includes('layout(location=2) out uvec4 o_meta;'));

  mrtGl.toggle();
  mrtGl.prepare([makeLine({ x1: 0, y1: 0, x2: 50, y2: 0, seen: true })], makeMobj({ isPlayer: true }), [], 1.5, false, true);
  mrtGl.draw();
  assert.deepEqual(clears, [['fv', 0], ['fv', 1], ['uiv', 2]]);
  void plainGl;
});

console.log(`\nAll ${passed} automap tests passed!`);
