# Visual Regression Testing (Original DOOM vs WebGPU-DOOM)

WebGPU-DOOM includes a single-command visual regression harness that renders deterministic gameplay scenarios in **both**:

1. **Original DOOM (Native reference)** — unmodified **Chocolate Doom 3.1.1** (100% vanilla DOS DOOM 1.9 playsim + software renderer + `PLAYPAL`/`COLORMAP` + status bar + automap) compiled with a zero-dependency pure-C headless capture driver (`tools/visual-regression/native/headless_driver.c`). Runs completely offscreen at 1000+ tics/sec and writes exact `320×200` RGBA PNGs + per-tic playsim telemetry JSON.
2. **WebGPU-DOOM (Browser)** — isolated headless Chromium launched by `playwright-core` (with hardware WebGPU enabled; never connects to any existing Chrome CDP session) running `index.html?renderer=webgpu&dev&nostats&pack=retro` (or `?renderer=webgl` with `--backend webgl2`) against an ephemeral localhost (`127.0.0.1`) HTTP server.

Both engines run on the exact same `doom1.wad`, step the exact same deterministic tics, and are compared side-by-side on both **perceptual/pixel visual metrics** and **bit-exact playsim telemetry** (`x`, `y`, `z`, `angle`, `health`, `armorPoints`, `readyWeapon`, `palette`, `automapActive`, `prndIndex`).

---

## Quick Start

```bash
npm run test:visual
```

On the first run, the harness automatically:
1. Builds WebGPU-DOOM (`dist/`).
2. Clones Chocolate Doom `3.1.1` into `~/src/chocolate-doom+chocolate-doom` (overrideable via `CHOCOLATE_DOOM_SRC`) if not already present (an existing checkout must be an unmodified git checkout of the `chocolate-doom-3.1.1` tag, or the run stops with an error), and compiles the headless native binary into `.visual-regression/bin/doom-native-capture` using only your system C compiler (`clang`/`cc`/`gcc`), `-lz`, and `-lm` (no SDL2, CMake, or Homebrew libraries required).
3. Runs all scenarios in both Original DOOM and WebGPU-DOOM, compares every frame, writes side-by-side 3-panel diff composites + an HTML/JSON report into `test-results/visual-regression/`, and exits `0` on pass or `1` on failure.

### Prerequisites
- Node.js + `npm ci` (`playwright-core` is installed as a `devDependency`)
- A C99 compiler with `zlib` (macOS: Xcode Command Line Tools; Linux: `gcc`/`clang` + `zlib1g-dev`)
- Chromium or Google Chrome (automatically discovered from `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, Playwright's cache via `npx playwright-core install chromium`, or system Chrome)

---

## CLI Options

Pass flags after `--`:

```bash
# Run a single scenario (fast iteration while fixing a bug)
npm run test:visual -- --scenario custom-lmp-e1m1

# Run against the WebGL2 backend as well
npm run test:visual -- --backend webgl2

# Save/refresh reference snapshots from native Original DOOM
npm run test:visual -- --update-snapshots

# Compare WebGPU-DOOM against saved snapshots (no native C execution)
npm run test:visual -- --snapshots-only

# Self-test: inject a 15° camera angle offset to verify regression detection fails loudly
npm run test:visual -- --scenario custom-lmp-e1m1 --inject-angle-offset 15

# List all registered scenarios
npm run test:visual -- --list

# Force rebuild of the headless Chocolate Doom binary
npm run test:visual -- --rebuild-native
```

---

## How Comparison & Normalization Work

Original DOOM renders `320×200` with `1.2×` non-square CRT pixels (`4:3` display aspect), while WebGPU-DOOM renders `640×480` (`4:3`) with CRT aspect correction built into `computeViewportLayout`.

To avoid false positives from software-column vs GPU-triangle subpixel rasterization while reliably catching real regressions (wrong camera angle, wrong weapon sprite, missing texture, lighting/palette flash mismatch, HUD discrepancy):

1. Both frames are area/box-resampled onto a canonical **`320×240` (4:3)** comparison grid (`normalizeFrame`).
2. Metrics are computed across the **Full Frame** (`320×240`), **3D Viewport** (rows `0–201`), and **Status Bar** (rows `202–239`):
   - **RMSE** & **MAE** (`0–255` RGB)
   - **Multi-Scale Perceptual SSIM (`MS-SSIM`)** blending full (`320×240`), half (`160×120`), and quarter (`80×60`) windowed SSIM — tolerant of 1px software-vs-GPU column jitter on close striped walls while highly sensitive to structural mismatches
   - **Macro SSIM (`80×60`)** — reliably catches camera-angle and layout bugs even against low-contrast walls
   - **Mismatched pixel %** (pixels exceeding `pixelTolerance`) and **mean RGB channel bias** (catches missing red/gold/green `PLAYPAL` tints)
3. **Playsim Telemetry Assertions**: Every gameplay frame also verifies bit-exact equality on `map`, `levelTime`, `x`, `y`, `z`, `angle`, `health`, `armorPoints`, `readyWeapon`, `palette`, `automapActive`, and `prndIndex`.

### Artifacts (`test-results/visual-regression/`, gitignored)
- `report.html` — interactive self-contained visual comparison report with PASS/FAIL badges, metrics, telemetry diffs, and 3-panel composites
- `report.json` — machine-readable summary and per-frame metrics/telemetry
- `composites/<scenario>_tic_<NNNNNN>.png` — side-by-side `[ Original DOOM | WebGPU-DOOM | Diff Heatmap ]` PNGs

---

## Baseline Scenarios

Defined in `tools/visual-regression/scenarios.ts`:
- `title-screen` — `TITLEPIC` 1:1 patch & palette parity
- `demo1-e1m5` — Built-in `DEMO1` (E1M5): spawn, gold pickup palette flash (`pal=10`), pistol muzzle flash, red damage tint (`pal=2`), shotgun combat + HUD message, rocket launcher
- `demo2-e1m3` — Built-in `DEMO2` (E1M3): spawn, strong damage tint (`pal=3`), shotgun corridor combat, mid-level lighting
- `demo3-e1m7` — Built-in `DEMO3` (E1M7): opening pickup tint, shotgun muzzle flash, deep red damage explosion (`pal=4`), dark-sector combat
- `custom-lmp-e1m1` — Declarative TypeScript timeline compiled into a genuine vanilla Doom 1.9 `.lmp` file on E1M1 Hangar
- `scripted-e1m1-weapons-automap` — Live-play scripted scenario on E1M1 exercising `idfa`, weapon switching (Shotgun, Chaingun), firing, and `Tab` Automap toggle
- `scripted-e1m5-chainsaw` — Live-play E1M5 Chainsaw combat (`idchoppers`, Shotgun Guy bites exercising exact C integer `ANG90/20` & `ANG90/21` turning + `MF_JUSTATTACKED` pull, then turning 110° away to saw thin air)
- `scripted-e1m5-chainsaw-no-autoaim` — Same E1M5 Chainsaw combat with `autoAim: false`, verifying thin-air swings never fall back to a stale global `lineTarget` and snap/lock player facing direction

---

## Authoring a New Scenario

Add a scenario to `tools/visual-regression/scenarios.ts` using `TimelineBuilder` (`tools/visual-regression/scenario-dsl.ts`):

- Use **`kind: 'custom-lmp'`** for pure movement/turning/firing/use/weapon-slot scenarios (compiled into a genuine binary vanilla Doom 1.9 `.lmp` file played identically via `-playdemo` in Chocolate Doom and `loadDemo` in WebGPU-DOOM).
- Use **`kind: 'scripted'`** when your scenario needs live-play cheats (`idchoppers`, `idfa`, `idkfa`, `iddqd`) or keyboard toggles (`toggleAutomap()` / `pressKey(KEY_TAB)`).

Example scripted weapon/combat scenario (e.g., giving Chainsaw, attacking an enemy, turning away, and attacking thin air):

```ts
import { TimelineBuilder, type VisualScenario } from './scenario-dsl.js';

function buildChainsawScenario(): VisualScenario {
  const tb = new TimelineBuilder();
  tb.idle(1)
    .cheat('idchoppers')        // give chainsaw (tic >= 1)
    .selectWeapon(0, 35)        // switch to slot 0 (chainsaw) and wait for raise
    .moveForward(50, 45)        // approach enemy
    .fire(8).capture()          // saw enemy
    .turnDegrees(90, 6)         // turn away from enemy
    .fire(8).capture();         // saw thin air — angle must NOT snap back!

  const timeline = tb.build();
  const [tHit, tMiss] = timeline.captureTics;
  return {
    id: 'scripted-e1m1-chainsaw',
    name: 'Chainsaw Attack & Turn-Away Parity',
    description: 'Verifies A_Saw does not snap back to a stale target when attacking thin air.',
    kind: 'scripted',
    episode: 1,
    map: 1,
    skill: 2,
    showMessages: false,
    timeline,
    frameLabels: {
      [tHit]: 'Chainsaw contact with enemy',
      [tMiss]: 'Turned 90 deg away sawing thin air',
    },
  };
}
```

Then run just your scenario:

```bash
npm run test:visual -- --scenario scripted-e1m1-chainsaw
```

Open `test-results/visual-regression/report.html` to inspect the side-by-side Original DOOM vs WebGPU-DOOM frames and diff heatmaps.
