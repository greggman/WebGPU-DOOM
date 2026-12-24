// Baseline visual regression scenario suite comparing Original DOOM (Chocolate Doom 3.1.1)
// side-by-side against WebGPU-DOOM (Retro render pack).
//
// To add a new regression scenario (for example, testing weapon behavior, combat,
// lighting, or automap): define a `VisualScenario` using `TimelineBuilder` and
// append it to `SCENARIOS` below. Run just your scenario with:
//   npm run test:visual -- --scenario <id>

import { TimelineBuilder, type VisualScenario } from './scenario-dsl.js';

function buildCustomE1M1LmpScenario(): VisualScenario {
  const tb = new TimelineBuilder();
  // Tic 1: E1M1 opening view
  tb.idle(1).capture();
  // Run forward into the Hangar pillar room & turn slightly left toward the armor bonuses
  tb.moveForward(50, 22).turnDegrees(35, 6).moveForward(50, 26).capture();
  // Fire pistol (muzzle flash + wake monsters!) and step forward
  tb.fire(2).capture();
  tb.idle(12).turnDegrees(-45, 6).moveForward(50, 28).capture();

  const timeline = tb.build();
  const [t1, t2, t3, t4] = timeline.captureTics;
  return {
    id: 'custom-lmp-e1m1',
    name: 'Custom .lmp Demo (E1M1 Hangar)',
    description:
      'Declarative TypeScript timeline compiled into a genuine vanilla Doom 1.9 .lmp binary and replayed in both Chocolate Doom and WebGPU-DOOM.',
    kind: 'custom-lmp',
    episode: 1,
    map: 1,
    skill: 2,
    timeline,
    frameLabels: {
      [t1]: 'E1M1 spawn',
      [t2]: 'Hangar movement & turn',
      [t3]: 'Pistol fire & muzzle flash',
      [t4]: 'Turn right & advance',
    },
  };
}

function buildScriptedWeaponsAndAutomapScenario(): VisualScenario {
  const tb = new TimelineBuilder();
  // Give full arsenal via vanilla `idfa` cheat (suppressing cheat text banner since
  // WebGPU-DOOM intentionally uses plain wording in m_cheat.ts).
  tb.idle(1);
  tb.cheat('idfa');
  // Switch to Shotgun (slot 2) and wait for lower/raise animation
  tb.selectWeapon(2, 34).capture();
  // Walk forward into Hangar room and fire the Shotgun (muzzle flash + ammo update)
  tb.moveForward(50, 20).fire(2).capture();
  // Wait for shotgun recoil, then switch to Chaingun (slot 3)
  tb.idle(32).selectWeapon(3, 36).capture();
  // Open Automap (Tab), step 4 tics to render overhead map + E1M1 title + status bar
  tb.toggleAutomap().idle(4).capture();
  // Close Automap and verify clean return to 3D viewport
  tb.toggleAutomap().idle(2).capture();

  const timeline = tb.build();
  const [t1, t2, t3, t4, t5] = timeline.captureTics;
  return {
    id: 'scripted-e1m1-weapons-automap',
    name: 'Scripted Live Play (idfa, Shotgun, Chaingun, Automap)',
    description:
      'Live-play scripted scenario using vanilla cheat injection (idfa), weapon switches, firing, and Tab Automap toggle.',
    kind: 'scripted',
    episode: 1,
    map: 1,
    skill: 2,
    showMessages: false,
    timeline,
    frameLabels: {
      [t1]: 'Shotgun raised after idfa',
      [t2]: 'Shotgun fire & muzzle flash',
      [t3]: 'Chaingun equipped',
      [t4]: 'Automap open (Tab)',
      [t5]: 'Automap closed back to 3D',
    },
  };
}

function buildChainsawTimeline() {
  const tb = new TimelineBuilder();
  // E1M5 Phobos Lab (flat z=0 floor around the Shotgun Guy):
  // Give chainsaw via idchoppers, raise it, cross the bridge, wake the Shotgun Guy
  // so his hitscan A_SPosAttack runs (populating global lineTarget), then rush in
  // for two continuous chainsaw hits (exercising ANG90/20 & ANG90/21 turn math +
  // MF_JUSTATTACKED pull), stop firing, turn 110° away toward thin air, and fire
  // the chainsaw into empty space — the camera must NOT snap back!
  tb.idle(1)
    .cheat('idchoppers')
    .selectWeapon(0, 35)
    .turnDegrees(-10, 2)
    .moveForward(50, 34)
    .turnDegrees(10, 2)
    .moveForward(50, 14)
    .turnDegrees(-42, 3)
    .fire(4)
    .idle(63)
    .turnDegrees(86, 4)
    .moveForward(50, 6)
    .fire(4).capture()   // Frame 1: 1st chainsaw bite on Shotgun Guy (exercises ANG90/21)
    .fire(4).capture()   // Frame 2: 2nd continuous chainsaw bite + MF_JUSTATTACKED pull
    .idle(4)             // Release fire -> cleanly returns to S_SAW ready state
    .turnDegrees(110, 5) // Turn 110° away toward empty corridor / thin air
    .capture()           // Frame 3: facing thin air BEFORE attacking again
    .fire(12).capture(); // Frame 4: attacking thin air — angle must match Original DOOM!
  return tb.build();
}

function buildChainsawScenario(autoAim: boolean): VisualScenario {
  const timeline = buildChainsawTimeline();
  const [tHit1, tHit2, tTurnAway, tThinAir] = timeline.captureTics;
  return {
    id: autoAim ? 'scripted-e1m5-chainsaw' : 'scripted-e1m5-chainsaw-no-autoaim',
    name: autoAim
      ? 'Chainsaw Combat & Thin-Air Turn-Away (Vanilla Auto-Aim)'
      : 'Chainsaw Combat & Thin-Air Turn-Away (Auto-Aim OFF)',
    description: autoAim
      ? 'E1M5 chainsaw combat verifying exact ANG90/20 & ANG90/21 integer turn parity, MF_JUSTATTACKED forward pull, and thin-air swing control vs Original DOOM.'
      : 'E1M5 chainsaw combat with Auto-Aim OFF verifying thin-air swings never fall back to a stale global lineTarget and snap/lock the player angle.',
    kind: 'scripted',
    episode: 1,
    map: 5,
    skill: 2,
    showMessages: false,
    autoAim,
    timeline,
    frameLabels: {
      [tHit1]: 'Chainsaw bite #1 on Shotgun Guy',
      [tHit2]: 'Chainsaw bite #2 (continuous pull)',
      [tTurnAway]: 'Turned 110 deg away (before thin-air fire)',
      [tThinAir]: 'Sawing thin air (no angle snap/lock)',
    },
  };
}

export const SCENARIOS: readonly VisualScenario[] = [
  {
    id: 'title-screen',
    name: 'Title Screen (TITLEPIC)',
    description: '1:1 vanilla TITLEPIC patch decoding, PLAYPAL colors, and 4:3 CRT framing.',
    kind: 'title',
    pageName: 'TITLEPIC',
    thresholds: {
      pixelTolerance: 20,
      maxRmse: 6,
      minSsim: 0.985,
      minMsSsim: 0.99,
      minMacroSsim: 0.99,
      maxMismatchPct: 5,
      maxStatusBarRmse: 6,
      minStatusBarSsim: 0.985,
      maxMeanChannelBias: 4,
    },
  },
  {
    id: 'demo1-e1m5',
    name: 'Built-in DEMO1 (E1M5 Phobos Lab)',
    description:
      'Vanilla DEMO1 sampled across spawn, gold pickup palette flash, muzzle flash, red damage tint, shotgun combat, and rocket launcher.',
    kind: 'builtin-demo',
    demo: 'DEMO1',
    frames: [
      { tic: 1, label: 'E1M5 spawn & nukage pit' },
      { tic: 62, label: 'Pickup gold palette flash (pal=10)' },
      { tic: 88, label: 'Pistol muzzle flash & combat' },
      { tic: 238, label: 'Damage red palette flash (pal=2)' },
      { tic: 750, label: 'Shotgun combat, barrel & HUD message' },
      { tic: 1550, label: 'Rocket launcher combat' },
    ],
  },
  {
    id: 'demo2-e1m3',
    name: 'Built-in DEMO2 (E1M3 Toxin Refinery)',
    description:
      'Vanilla DEMO2 sampled across E1M3 start, heavy red pain tint, shotgun combat, and mid-level exploration.',
    kind: 'builtin-demo',
    demo: 'DEMO2',
    frames: [
      { tic: 1, label: 'E1M3 start room' },
      { tic: 191, label: 'Strong damage red palette tint (pal=3)' },
      { tic: 350, label: 'Shotgun combat in corridor' },
      { tic: 900, label: 'Mid-level E1M3 movement & lighting' },
    ],
  },
  {
    id: 'demo3-e1m7',
    name: 'Built-in DEMO3 (E1M7 Computer Station)',
    description:
      'Vanilla DEMO3 sampled across opening pickup flash, shotgun muzzle flash, deep red damage flash, and dark-sector combat.',
    kind: 'builtin-demo',
    demo: 'DEMO3',
    frames: [
      { tic: 1, label: 'E1M7 opening & pickup tint (pal=10)' },
      { tic: 145, label: 'Shotgun muzzle flash' },
      { tic: 207, label: 'Deep red damage palette flash (pal=4)' },
      { tic: 500, label: 'E1M7 hallway combat' },
    ],
  },
  buildCustomE1M1LmpScenario(),
  buildScriptedWeaponsAndAutomapScenario(),
  buildChainsawScenario(true),
  buildChainsawScenario(false),
];
