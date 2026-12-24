// The intermission ("finished" / "entering" screens). Ported from
// linuxdoom-1.10/wi_stuff.c with full Episodes 1-4 (Shareware, Registered, and
// Ultimate DOOM retail) support.
//
// Two screens over the episode backdrop (WIMAP0/1/2 + WIA* map anims for Ep 1-3,
// or INTERPIC without map anims/splats/pointer for Episode 4 "Thy Flesh Consumed"):
//   StatCount  — the finished level's name, then kills/items/secret counting
//                up on the right while their labels sit on the left, then the
//                completion time and the par time along the bottom.
//   ShowNextLoc— splats on every level visited so far and a flashing "you are
//                here" pointer on the next one (Ep 1-3), plus "Entering" title.
// A "use"/fire press accelerates each stage (snap the count, then advance).
//
// This is browser-only display code: it never runs in the headless timedemo or
// an attract demo (the intermission isn't part of a recorded demo), and it
// draws no P_Random, so demo playback is untouched. Sounds go straight to the
// audio backend like the weapon/pickup code does.

import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';
import { S_StartSound } from './s_sound.js';

const TICRATE = 35;
const NUMMAPS = 9;
const NUMEPISODES = 4;

// Vanilla g_game.c par time tables in seconds.
export const PAR_E1: readonly number[] = [30, 75, 120, 90, 165, 180, 180, 30, 165];
export const PAR_E2: readonly number[] = [90, 90, 90, 120, 90, 360, 240, 30, 170];
export const PAR_E3: readonly number[] = [90, 45, 90, 150, 90, 90, 165, 30, 135];
export const PAR_DOOM1: readonly (readonly number[])[] = [PAR_E1, PAR_E2, PAR_E3];
export const PAR_DOOM2: readonly number[] = [
  30, 90, 120, 120, 90, 150, 120, 120, 270, 90,
  210, 150, 150, 150, 210, 150, 420, 150, 210, 150,
  240, 150, 180, 150, 150, 300, 330, 420, 300, 180,
  120, 30,
];

/** Vanilla par time (seconds) for an ExMy or MAPxx map name, or 0 if none (e.g. Episode 4). */
export function parTimeForMap(mapName: string): number {
  const d1 = /^E(\d)M(\d)$/i.exec(mapName);
  if (d1) {
    const ep = parseInt(d1[1], 10);
    const map = parseInt(d1[2], 10);
    return PAR_DOOM1[ep - 1]?.[map - 1] ?? 0;
  }
  const d2 = /^MAP(\d\d)$/i.exec(mapName);
  if (d2) {
    const map = parseInt(d2[1], 10);
    return PAR_DOOM2[map - 1] ?? 0;
  }
  return 0;
}

/**
 * Vanilla g_game.c G_DoCompleted level progression (including per-episode secret-return
 * routing: E1M9->E1M4, E2M9->E2M6, E3M9->E3M7, E4M9->E4M3, and DOOM II secret maps).
 */
export function nextMapName(current: string, secret: boolean): string {
  const d1 = /^E(\d)M(\d)$/i.exec(current);
  if (d1) {
    const ep = parseInt(d1[1], 10);
    const map = parseInt(d1[2], 10);
    if (secret) return `E${ep}M9`;
    if (map === 9) {
      const ret = ep === 1 ? 4 : ep === 2 ? 6 : ep === 3 ? 7 : ep === 4 ? 3 : 4;
      return `E${ep}M${ret}`;
    }
    if (map === 8) return `E${ep}M1`;
    return `E${ep}M${map + 1}`;
  }
  const d2 = /^MAP(\d\d)$/i.exec(current);
  if (d2) {
    const map = parseInt(d2[1], 10);
    if (secret) {
      if (map === 15) return 'MAP31';
      if (map === 31) return 'MAP32';
    }
    if (map === 31 || map === 32) return 'MAP16';
    return `MAP${String(map + 1).padStart(2, '0')}`;
  }
  return current;
}

/** Vanilla intermission percentage: max(1, total) denominator -> 0% when total is 0. */
export function intermissionPercent(n: number, total: number): number {
  return Math.floor((100 * n) / Math.max(1, total));
}

// wi_stuff.c layout constants (320x200 virtual space).
const WI_TITLEY = 2;
const SP_STATSX = 50;
const SP_STATSY = 50;
const SP_TIMEX = 16;
const SP_TIMEY = 200 - 32;
const SHOWNEXTLOCDELAY = 4;

// Where each level sits on the Episode 1-3 world maps (wi_stuff.c lnodes[0..2]).
export const LNODES: readonly (readonly [number, number][])[] = [
  // Episode 1 (Knee-Deep in the Dead)
  [
    [185, 164], [148, 143], [69, 122], [209, 102], [116, 89],
    [166, 55], [71, 56], [135, 29], [71, 24],
  ],
  // Episode 2 (The Shores of Hell)
  [
    [254, 25], [97, 50], [188, 64], [128, 78], [214, 92],
    [133, 130], [208, 136], [148, 140], [235, 158],
  ],
  // Episode 3 (Inferno)
  [
    [156, 168], [48, 154], [174, 95], [265, 75], [130, 48],
    [279, 23], [198, 48], [140, 25], [281, 136],
  ],
];

interface AnimDef {
  type: 'always' | 'level';
  period: number;
  nanims: number;
  loc: readonly [number, number];
  /** For ANIM_LEVEL (Episode 2): next-level index that reveals this stage. */
  data1?: number;
  /** Lump index in WIA<epsd><idx><frame> (E2 reuses WIA10400 for stage 8). */
  lumpIndex: number;
}

const ANIM_PERIOD = (TICRATE / 3) | 0;
const ANIM_PERIOD_E3_LAST = (TICRATE / 4) | 0;

// Vanilla wi_stuff.c epsd0animinfo / epsd1animinfo / epsd2animinfo.
const EP_ANIMS: readonly (readonly AnimDef[])[] = [
  // Episode 1: 10 always-blinking lights (WIA00000..WIA00902)
  [
    [224, 104], [184, 160], [112, 136], [72, 112], [88, 96],
    [64, 48], [192, 40], [136, 16], [80, 16], [64, 24],
  ].map((loc, i): AnimDef => ({
    type: 'always', period: ANIM_PERIOD, nanims: 3, loc: loc as [number, number], lumpIndex: i,
  })),
  // Episode 2: Tower of Babel construction stages (WIA10000..WIA10702)
  [
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 1, lumpIndex: 0 },
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 2, lumpIndex: 1 },
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 3, lumpIndex: 2 },
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 4, lumpIndex: 3 },
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 5, lumpIndex: 4 },
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 6, lumpIndex: 5 },
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 7, lumpIndex: 6 },
    { type: 'level', period: ANIM_PERIOD, nanims: 3, loc: [192, 144], data1: 8, lumpIndex: 7 },
    { type: 'level', period: ANIM_PERIOD, nanims: 1, loc: [128, 136], data1: 8, lumpIndex: 4 },
  ],
  // Episode 3: 6 always-animated flames/geysers (WIA20000..WIA20502)
  [
    { type: 'always', period: ANIM_PERIOD, nanims: 3, loc: [104, 168], lumpIndex: 0 },
    { type: 'always', period: ANIM_PERIOD, nanims: 3, loc: [40, 136], lumpIndex: 1 },
    { type: 'always', period: ANIM_PERIOD, nanims: 3, loc: [160, 96], lumpIndex: 2 },
    { type: 'always', period: ANIM_PERIOD, nanims: 3, loc: [104, 80], lumpIndex: 3 },
    { type: 'always', period: ANIM_PERIOD, nanims: 3, loc: [120, 32], lumpIndex: 4 },
    { type: 'always', period: ANIM_PERIOD_E3_LAST, nanims: 3, loc: [40, 0], lumpIndex: 5 },
  ],
  // Episode 4 (Ultimate DOOM): static INTERPIC, zero map animations.
  [],
];

const pad2 = (n: number): string => (n < 10 ? '0' + n : '' + n);

export interface WIStart {
  /** 1-based episode number (1..4). Defaults to 1. */
  episode?: number;
  /** 0-based index of the finished level (E*M1 = 0). */
  last: number;
  /** 0-based index of the level being entered. */
  next: number;
  /** Percentages 0..100 (already computed by the caller). */
  kills: number;
  items: number;
  secret: number;
  /** Completion time and par time, in seconds. */
  time: number;
  par: number;
  /** Episode ender: show the tally, then finish — no "entering next" screen. */
  episodeEnd?: boolean;
  /** True once the player has completed the episode's secret level (E*M9). */
  didsecret?: boolean;
}

export interface Intermission {
  /** True once the whole intermission is over — load the next level. */
  done: boolean;
  /** Begin the "finished" screen for a just-completed level. */
  start(a: WIStart): void;
  /** Advance one 35Hz tic: animations, the count-up, sounds. */
  tick(): void;
  /** A use/fire press: accelerate the current stage. */
  advance(): void;
  /** Build this frame's patch quads. */
  draw(patchOf: Map<string, IndexedImage>): Quad[];
}

/** Every WAD lump the intermission needs across Episodes 1-4, for the HUD atlas. */
export function wiLumps(): string[] {
  const names = [
    'WIMAP0', 'WIMAP1', 'WIMAP2', 'INTERPIC',
    'WIF', 'WIENTER', 'WIOSTK', 'WIOSTI', 'WISCRT2',
    'WITIME', 'WIPAR', 'WIPCNT', 'WICOLON', 'WIMINUS', 'WISUCKS',
    'WISPLAT', 'WIURH0', 'WIURH1',
  ];
  for (let i = 0; i <= 9; i++) names.push('WINUM' + i);
  for (let ep = 0; ep < NUMEPISODES; ep++) {
    for (let i = 0; i < NUMMAPS; i++) names.push(`WILV${ep}${i}`);
  }
  const seenAnim = new Set<string>();
  for (let ep = 0; ep < EP_ANIMS.length; ep++) {
    for (const a of EP_ANIMS[ep]) {
      for (let f = 0; f < a.nanims; f++) {
        const lump = `WIA${ep}${pad2(a.lumpIndex)}${pad2(f)}`;
        if (!seenAnim.has(lump)) {
          seenAnim.add(lump);
          names.push(lump);
        }
      }
    }
  }
  return names;
}

export function createIntermission(): Intermission {
  // Per-animation runtime for the active episode: ctr is the current frame (-1 = hidden).
  let anims: { def: AnimDef; ctr: number; nexttic: number }[] = [];

  let bcnt = 0;                 // background tic counter (drives anims + sound cadence)
  let state: 'stat' | 'next' | 'done' = 'stat';
  let accelerate = false;

  let epsd = 0;                 // 0-based episode (0..3)
  let last = 0, next = 0;
  let episodeEnd = false; // last level of the episode: skip the "entering" screen
  let didsecret = false;  // secret level visited: splat node 8 on the world map
  let tKills = 0, tItems = 0, tSecret = 0, tTime = 0, tPar = 0; // targets

  let spState = 1;
  let cntPause = TICRATE;
  let cntKills = -1, cntItems = -1, cntSecret = -1, cntTime = -1, cntPar = -1;
  let cnt = 0;                  // ShowNextLoc countdown
  let pointerOn = true;         // "you are here" flash

  const wi: Intermission = { done: false, start, tick, advance, draw };

  function initAnimatedBack(): void {
    const defs = EP_ANIMS[epsd] ?? [];
    anims = defs.map((def, i) => ({
      def,
      ctr: -1,
      // Stagger initial phase for ANIM_ALWAYS; ANIM_LEVEL wakes immediately when reached.
      nexttic: def.type === 'always'
        ? bcnt + 1 + ((i * 7) % def.period)
        : bcnt + 1,
    }));
  }

  function updateAnimatedBack(): void {
    for (let i = 0; i < anims.length; i++) {
      const a = anims[i];
      if (bcnt < a.nexttic) continue;
      if (a.def.type === 'always') {
        if (++a.ctr >= a.def.nanims) a.ctr = 0;
        a.nexttic = bcnt + a.def.period;
      } else if (a.def.type === 'level') {
        // Vanilla wi_stuff.c: E2 Tower of Babel stages appear once reaching that level
        // (and animation 7 — the E2M9 fire — only appears on ShowNextLoc).
        if (!(state === 'stat' && i === 7) && next === a.def.data1) {
          a.ctr++;
          if (a.ctr >= a.def.nanims) a.ctr = a.def.nanims - 1;
          a.nexttic = bcnt + a.def.period;
        }
      }
    }
  }

  function initStats(): void {
    state = 'stat';
    accelerate = false;
    spState = 1;
    cntKills = cntItems = cntSecret = cntTime = cntPar = -1;
    cntPause = TICRATE;
    initAnimatedBack();
  }

  function initShowNextLoc(): void {
    state = 'next';
    accelerate = false;
    cnt = SHOWNEXTLOCDELAY * TICRATE;
    initAnimatedBack();
  }

  function start(a: WIStart): void {
    epsd = Math.max(0, Math.min(NUMEPISODES - 1, (a.episode ?? 1) - 1));
    last = Math.max(0, Math.min(NUMMAPS - 1, a.last));
    next = Math.max(0, Math.min(NUMMAPS - 1, a.next));
    episodeEnd = a.episodeEnd ?? false;
    didsecret = a.didsecret ?? false;
    tKills = a.kills; tItems = a.items; tSecret = a.secret;
    tTime = a.time; tPar = a.par;
    bcnt = 0;
    wi.done = false;
    initStats();
  }

  function advance(): void { accelerate = true; }

  function updateStats(): void {
    updateAnimatedBack();

    // A press before the tally finishes snaps every counter to its final value.
    if (accelerate && spState !== 10) {
      accelerate = false;
      cntKills = tKills; cntItems = tItems; cntSecret = tSecret;
      cntTime = tTime; cntPar = tPar;
      S_StartSound(null, 'sfx_barexp');
      spState = 10;
    }

    if (spState === 2) {
      cntKills += 2;
      if (!(bcnt & 3)) S_StartSound(null, 'sfx_pistol');
      if (cntKills >= tKills) { cntKills = tKills; S_StartSound(null, 'sfx_barexp'); spState++; }
    } else if (spState === 4) {
      cntItems += 2;
      if (!(bcnt & 3)) S_StartSound(null, 'sfx_pistol');
      if (cntItems >= tItems) { cntItems = tItems; S_StartSound(null, 'sfx_barexp'); spState++; }
    } else if (spState === 6) {
      cntSecret += 2;
      if (!(bcnt & 3)) S_StartSound(null, 'sfx_pistol');
      if (cntSecret >= tSecret) { cntSecret = tSecret; S_StartSound(null, 'sfx_barexp'); spState++; }
    } else if (spState === 8) {
      if (!(bcnt & 3)) S_StartSound(null, 'sfx_pistol');
      cntTime += 3;
      if (cntTime >= tTime) cntTime = tTime;
      cntPar += 3;
      if (cntPar >= tPar) {
        cntPar = tPar;
        if (cntTime >= tTime) { S_StartSound(null, 'sfx_barexp'); spState++; }
      }
    } else if (spState === 10) {
      // After the tally: the episode ender finishes straight away (the finale
      // follows); otherwise show the "entering next level" map.
      if (accelerate) {
        S_StartSound(null, 'sfx_sgcock');
        if (episodeEnd) { state = 'done'; wi.done = true; }
        else initShowNextLoc();
      }
    } else if (spState & 1) {
      if (!--cntPause) {
        spState++;
        cntPause = TICRATE;
        // Initialize each counter to 0 as its tally state starts so counts step
        // cleanly (0, 2, 4... and 0, 3, 6...) instead of -1 -> 1 -> 3.
        if (spState === 2) cntKills = 0;
        else if (spState === 4) cntItems = 0;
        else if (spState === 6) cntSecret = 0;
        else if (spState === 8) { cntTime = 0; cntPar = 0; }
      }
    }
  }

  function updateShowNextLoc(): void {
    updateAnimatedBack();
    if (!--cnt || accelerate) { state = 'done'; wi.done = true; }
    else pointerOn = (cnt & 31) < 20;
  }

  function tick(): void {
    bcnt++;
    if (state === 'stat') updateStats();
    else if (state === 'next') updateShowNextLoc();
  }

  // --- drawing -----------------------------------------------------------
  // All coordinates are wi_stuff.c's V_DrawPatch origins; the HUD applies the
  // patch's own left/top offset, exactly as V_DrawPatch does.

  function backgroundLump(patchOf: Map<string, IndexedImage>): string {
    if (epsd === 3) {
      if (patchOf.has('INTERPIC')) return 'INTERPIC';
      return patchOf.has('WIMAP0') ? 'WIMAP0' : 'INTERPIC';
    }
    const mapName = `WIMAP${epsd}`;
    if (patchOf.has(mapName)) return mapName;
    if (patchOf.has('INTERPIC')) return 'INTERPIC';
    return 'WIMAP0';
  }

  function levelPatchName(patchOf: Map<string, IndexedImage>, idx: number): string {
    const exact = `WILV${epsd}${idx}`;
    if (patchOf.has(exact)) return exact;
    return `WILV0${idx}`;
  }

  function draw(patchOf: Map<string, IndexedImage>): Quad[] {
    const q: Quad[] = [{ name: backgroundLump(patchOf), x: 0, y: 0 }];
    for (const a of anims) {
      if (a.ctr >= 0) {
        const lump = `WIA${epsd}${pad2(a.def.lumpIndex)}${pad2(a.ctr)}`;
        if (patchOf.has(lump)) {
          q.push({ name: lump, x: a.def.loc[0], y: a.def.loc[1] });
        }
      }
    }
    if (state === 'next') drawShowNextLoc(q, patchOf);
    else drawStats(q, patchOf);
    return q;
  }

  function centered(q: Quad[], patchOf: Map<string, IndexedImage>, name: string, y: number): number {
    const img = patchOf.get(name);
    const w = img ? img.width : 0;
    const h = img ? img.height : 0;
    q.push({ name, x: ((320 - w) / 2) | 0, y });
    return h;
  }

  // WI_drawNum: n right-aligned so its right edge is at x. Returns the new
  // (leftmost) x. `digits < 0` means "as many as the number needs".
  function drawNum(q: Quad[], patchOf: Map<string, IndexedImage>, x: number, y: number, n: number, digits: number): number {
    const fw = patchOf.get('WINUM0')?.width ?? 0;
    if (digits < 0) {
      if (n === 0) digits = 1;
      else { digits = 0; let t = n; while (t) { t = (t / 10) | 0; digits++; } }
    }
    const neg = n < 0;
    if (neg) n = -n;
    while (digits-- > 0) {
      x -= fw;
      q.push({ name: 'WINUM' + (n % 10), x, y });
      n = (n / 10) | 0;
    }
    if (neg) { x -= 8; q.push({ name: 'WIMINUS', x, y }); }
    return x;
  }

  // WI_drawPercent: the digits then a "%" whose left edge is at x.
  function drawPercent(q: Quad[], patchOf: Map<string, IndexedImage>, x: number, y: number, p: number): void {
    if (p < 0) return;
    q.push({ name: 'WIPCNT', x, y });
    drawNum(q, patchOf, x, y, p, -1);
  }

  // WI_drawTime: t seconds as M:SS, right-aligned ending at x. The minutes field
  // is dropped entirely for sub-minute times (":30"), exactly like DOOM — so the
  // par time shows ":30" while a longer completion time shows "1:23".
  function drawTime(q: Quad[], patchOf: Map<string, IndexedImage>, x: number, y: number, t: number): void {
    if (t < 0) return;
    const colonW = patchOf.get('WICOLON')?.width ?? 0;
    if (t <= 61 * 59) {
      let div = 1;
      do {
        const n = ((t / div) | 0) % 60;
        x = drawNum(q, patchOf, x, y, n, 2) - colonW;
        div *= 60;
        if (div === 60 || ((t / div) | 0) > 0) q.push({ name: 'WICOLON', x, y });
      } while (((t / div) | 0) > 0);
    } else {
      const sucksW = patchOf.get('WISUCKS')?.width ?? 0;
      q.push({ name: 'WISUCKS', x: x - sucksW, y });
    }
  }

  function drawStats(q: Quad[], patchOf: Map<string, IndexedImage>): void {
    const numH = patchOf.get('WINUM0')?.height ?? 0;
    const lh = ((3 * numH) / 2) | 0;

    // "Level name" then "finished", centered near the top.
    let y = WI_TITLEY;
    const nameH = centered(q, patchOf, levelPatchName(patchOf, last), y);
    y += ((5 * nameH) / 4) | 0;
    centered(q, patchOf, 'WIF', y);

    // Labels on the left, percentages right-aligned on the right.
    const right = 320 - SP_STATSX;
    q.push({ name: 'WIOSTK', x: SP_STATSX, y: SP_STATSY });
    drawPercent(q, patchOf, right, SP_STATSY, cntKills);
    q.push({ name: 'WIOSTI', x: SP_STATSX, y: SP_STATSY + lh });
    drawPercent(q, patchOf, right, SP_STATSY + lh, cntItems);
    q.push({ name: 'WISCRT2', x: SP_STATSX, y: SP_STATSY + 2 * lh });
    drawPercent(q, patchOf, right, SP_STATSY + 2 * lh, cntSecret);

    // Time and par along the bottom. Episode 4 has no official par times in Ultimate DOOM.
    q.push({ name: 'WITIME', x: SP_TIMEX, y: SP_TIMEY });
    drawTime(q, patchOf, 160 - SP_TIMEX, SP_TIMEY, cntTime);
    if (epsd < 3 || tPar > 0) {
      q.push({ name: 'WIPAR', x: 160 + SP_TIMEX, y: SP_TIMEY });
      drawTime(q, patchOf, 320 - SP_TIMEX, SP_TIMEY, cntPar);
    }
  }

  function drawOnLnode(q: Quad[], patchOf: Map<string, IndexedImage>, n: number, names: string[]): void {
    const nodes = LNODES[epsd];
    if (!nodes || !nodes[n]) return;
    const [lx, ly] = nodes[n];
    for (const name of names) {
      const img = patchOf.get(name);
      if (!img) continue;
      const left = lx - img.leftOffset, top = ly - img.topOffset;
      if (left >= 0 && left + img.width < 320 && top >= 0 && top + img.height < 200) {
        q.push({ name, x: lx, y: ly });
        return;
      }
    }
  }

  function drawShowNextLoc(q: Quad[], patchOf: Map<string, IndexedImage>): void {
    // Episodes 1-3 show world-map splats and the flashing "You Are Here" pointer.
    // Episode 4 uses static INTERPIC with no map nodes (wi_stuff.c: if (wbs->epsd != 3)).
    if (epsd < 3) {
      const splatLast = last === 8 ? next - 1 : last;
      for (let i = 0; i <= splatLast; i++) drawOnLnode(q, patchOf, i, ['WISPLAT']);
      // Splat the secret level once completed (wi_stuff.c: if (wbs->didsecret)).
      if (didsecret) drawOnLnode(q, patchOf, 8, ['WISPLAT']);
      // Flashing "you are here" on the level being entered.
      if (pointerOn) drawOnLnode(q, patchOf, next, ['WIURH0', 'WIURH1']);
    }

    // "Entering" then the next level's name, centered near the top.
    let y = WI_TITLEY;
    const enterH = centered(q, patchOf, 'WIENTER', y);
    y += ((5 * enterH) / 4) | 0;
    centered(q, patchOf, levelPatchName(patchOf, next), y);
  }

  return wi;
}
