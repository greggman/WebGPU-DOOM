// Browser entry: run the playsim and render it.
//
// The sim ticks at a fixed 35Hz (DOOM's rate — it's baked into every speed
// constant in the game) while rendering runs at vsync. They are decoupled by an
// accumulator: never tie the sim to the display rate, or the game speed changes
// with the monitor.

import { Wad, detectGameMode, inspectWad, type WadInfo } from './wad.js';
import {
  clearStoredPwads,
  createIndexedDbWadStore,
  resetToSharewareWad,
  storeUserWadBuffer,
  urlWithoutSharewareBypass,
  type WadApplyResult,
  type WadStore,
} from './wad-store.js';
import { wireWadUI } from './wad-ui.js';
import { loadTextures } from './textures.js';
import { buildLevelGeometry, mapYToWorldZ, syncMapSectors } from './level.js';
import { initSpriteDefs, buildSpriteList, isRenderableMobj } from './sprites.js';
import { perspectiveTan, perspectiveTanGL, lookAt, multiply } from './mat4.js';
import { type Quad } from './hud2d.js';
import { CRT_DISPLAY_ASPECT, computePaletteRow, computeViewportLayout, computePspriteRenderParams } from './view.js';
import { createIntermission, parTimeForMap, nextMapName, intermissionPercent } from './wi_stuff.js';
import { createFinale } from './f_finale.js';
import { loadOptions, saveOptions } from './options.js';
import {
  loadAutomapPrefs, loadControlsPrefs, loadTouchPrefs,
  saveAutomapPrefs, saveControlsPrefs, saveRenderPackPref, saveTouchPrefs,
  parseTouchModeFromSearch,
  DEFAULT_CONTROLS_PREFS, DEFAULT_TOUCH_PREFS,
  type AutomapPrefs, type ControlsPrefs, type TouchMode, type TouchPrefs,
} from './preferences.js';
import { createTouchDetector } from './touch-detect.js';
import {
  TouchInputState,
  clientToVirtualHud,
  findAdjacentWeapon,
  getWeaponSlotStates,
  type TouchTicOutput,
} from './touch-input.js';
import { wireTouchControls, type TouchScreenMode } from './touch-controls.js';
import { saveWaterPbrPreference } from './water-pbr.js';
import { computeViewRect, buildViewBorder } from './viewborder.js';
import { attractStep, isBrowserChord, isModifierOnlyKey } from './attract.js';
import { showEndoomOverlay } from './endoom.js';
import {
  S_ChangeMusic, S_StopMusic, S_Start, S_UpdateSounds, S_PauseSound, S_ResumeSound,
} from './s_sound.js';
import {
  createAudio, titleMusicFor, intermissionMusicFor, finaleMusicFor, levelMusicFor,
} from './sound.js';
import { createStatusBar, pspriteLump, drawText } from './st_stuff.js';
import { Menu } from './m_menu.js';
import { MouseControls, clampPitch } from './mouse_controls.js';
import { wireControlsUI, type ControlsUIHandle } from './controls-ui.js';
import { wireMobileConfigUI, type MobileConfigHandle } from './mobile-config-ui.js';
import { countActiveFilters, NONE_EFFECT } from './filter-config.js';
import { RETRO_PACK_ID } from './render-packs.js';
import { buildCrosshairQuad, shouldDrawCrosshair } from './crosshair.js';
import { PauseController, TICRATE, MS_PER_TIC, type GameMode } from './pause.js';
import { G_LoadLevel, type Level, type LevelOptions } from './g_level.js';
import {
  ADVANCE_KEYS,
  InputState,
  MAX_PL_MOVE,
  MOUSE_SPIKE_PX,
  PREVENT_DEFAULT_KEYS,
  RESTART_KEYS,
  cheatCharFromKeyEvent,
  encodeWeaponChangeButton,
  isMetaKey,
  isTextInputTarget,
  shouldPreventGameKeyDefault,
  weaponSlotForGameplay,
} from './g_input.js';
import { P_InitSwitchList, P_ConsumeGeoDirty, P_RestoreButtons, type SavedButton } from './p_switch.js';
import { P_ConsumeScrollDirty } from './p_spec.js';
import {
  defaultSaveStorage, listSaveSlots, loadFromSlot, saveToSlot,
  P_DeserializeGame, P_SerializeGame, type SaveStorage,
} from './p_saveg.js';
import { M_CheatKey, M_ResetCheatBuffer, type CheatEnv } from './m_cheat.js';
import { AM_Reveal } from './automap.js';
import { createFreeCamera } from './d_freecamera.js';
import { parseDemoBytes, readDemo } from './demo.js';
import { randomIndices } from './m_random.js';
import { ps_weapon, ps_flash, isWeaponAvailableInWad, WP_NOCHANGE } from './p_pspr.js';
import { BT_ATTACK, BT_USE, PST_DEAD, PST_LIVE, P_SetPendingWeapon } from './p_user.js';
import { P_KillMobj } from './p_inter.js';
import { MF, WP } from './info.js';
import type { PPlayer } from './p_local.js';
import { P_Ticker, P_LevelTime } from './p_ticker.js';
import { updateAnimTranslation } from './p_anim.js';
import { FRACUNIT } from './m_fixed.js';
import { SPRITE_FLOATS, type Renderer } from './renderer.js';
import { SID_WEAPON } from './spriteid.js';
import { createRenderPackController, isChristmasRenderPack, renderPackRegistry, type RenderPack } from './render-packs.js';
import { wireRenderPackSelector } from './render-pack-ui.js';
import { MAX_PBR_LIGHTS } from './pbr.js';
import { buildCameraFrustum, collectPbrLights, isAnyLiquidVisible } from './pbr-lights.js';
import {
  parseHolidayGreetingFromSearch,
  renderDoomGreetingCanvas,
  resolveHolidayBannerState,
  sanitizeHolidayGreeting,
} from './christmas-greeting.js';

const NO_TOUCH_DELTA: TouchTicOutput = { forwardMove: 0, sideMove: 0, angleTurn: 0, pitchDelta: 0, fire: false, use: false };

declare let Stats: any;
const stats = new Stats();
stats.showPanel( 1 ); // 0: fps, 1: ms, 2: mb, 3+: custom
document.body.appendChild( stats.dom );

const cross = (a: number[], b: number[]): number[] =>
  [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const norm = (v: number[]): number[] => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0]/l, v[1]/l, v[2]/l];
};

export interface RunGameOptions {
  wadInfo?: WadInfo;
  wadStore?: WadStore;
  reloadPage?: () => void;
}

function scopeSaveStorage(base: SaveStorage, scopeKey: string): SaveStorage {
  if (!scopeKey) return base;
  const prefix = `${scopeKey}:`;
  return {
    getItem: (k) => base.getItem(prefix + k),
    setItem: (k, v) => base.setItem(prefix + k, v),
    removeItem: (k) => base.removeItem(prefix + k),
  };
}

/**
 * The backend-agnostic game: sim, input, menus, the whole loop. It renders
 * exclusively through the Renderer, so the WebGPU and WebGL2 entry points differ
 * only in which backend they hand it.
 */
export async function runGame(
  canvas: HTMLCanvasElement,
  wad: Wad,
  renderer: Renderer,
  opts: RunGameOptions = {},
): Promise<void> {
  const wadInfo = opts.wadInfo ?? inspectWad(wad);
  const startMap = `E${wadInfo.episodes[0] ?? 1}M1`;
  const freeCam = createFreeCamera();
  // Everything optional (Render Packs, touch, web settings UI, WAD loader, ...) is
  // null or skipped when `import.meta.LITE` is set; see build-flags.d.ts.
  const renderPacks = import.meta.LITE ? null : createRenderPackController(renderer, renderPackRegistry);
  let customHolidayGreeting: string | null = import.meta.LITE ? null : parseHolidayGreetingFromSearch(location.search).greeting;
  let holidayBannerActive = false;
  let lastBannerKey = '';
  function syncHolidayVisuals(): void {
    if (!import.meta.LITE && renderPacks) {
      const pack = renderPacks.activePack;
      const isXmas = isChristmasRenderPack(pack);
      const retroStyle = Boolean(pack.holiday?.retroStyle ?? (pack.textures?.scale === 1));
      renderer.setChristmasMode?.(isXmas, retroStyle);
      const banner = resolveHolidayBannerState(isXmas && (pack.holiday?.menuGreeting ?? true), customHolidayGreeting);
      holidayBannerActive = banner.visible;
      const nextKey = banner.visible ? `${banner.text}|${retroStyle ? 'retro' : 'upscaled'}` : '';
      if (nextKey !== lastBannerKey) {
        lastBannerKey = nextKey;
        if (banner.visible && typeof document !== 'undefined') {
          const bannerCanvas = renderDoomGreetingCanvas(banner.text, retroStyle ? 'retro' : 'upscaled');
          renderer.setHolidayBanner?.(bannerCanvas, retroStyle);
        } else {
          renderer.setHolidayBanner?.(null, false);
        }
      }
    }
  }
  const pbrLightPosRad = new Float32Array(import.meta.LITE ? 0 : MAX_PBR_LIGHTS * 4);
  const pbrLightColInt = new Float32Array(import.meta.LITE ? 0 : MAX_PBR_LIGHTS * 4);
  const wallTex = loadTextures(wad);
  const spriteDefs = initSpriteDefs(wad);
  const intermission = createIntermission();
  const finale = createFinale();
  const statusBar = createStatusBar();
  const hasHelp2 = wad.checkNumForName('HELP2') >= 0;
  const hasDemo4 = wad.checkNumForName('DEMO4') >= 0;
  const wadGameMode = detectGameMode(wad);
  const isDoom2 = wadGameMode === 'commercial';
  const isShareware = wadGameMode === 'shareware';

  // Web Audio backend for sound effects and music (registers itself as the
  // s_sound.ts backend; the sim just calls S_StartSound).
  const audio = createAudio(wad);
  const hasLump = (name: string): boolean => wad.checkNumForName(name) >= 0;

  const MAX_SPRITES = 1024;
  const instances = new Float32Array(MAX_SPRITES * SPRITE_FLOATS);

  // Per-surface metadata (surfaceid.ts) costs a vertex float and a classification
  // pass, and only the G-buffer exposes it — so only the post-process builds,
  // which are exactly the ones with a postProcess control, ask for it.
  const surfaceMeta = !!renderer.postProcess;

  // --- per-level resources, rebuilt on every level change ------------------
  interface LevelState {
    level: Level;
    geo: ReturnType<typeof buildLevelGeometry>;
  }

  function installLevel(level: Level, savedButtons?: SavedButton[]): LevelState {
    const geo = buildLevelGeometry(wad, level.map, wallTex, surfaceMeta);
    // Switch textures use the WAD's SW1/SW2 pairs; they mutate these sidedefs.
    P_InitSwitchList(new Set(wallTex.keys()), level.map.sideDefs);
    if (savedButtons) P_RestoreButtons(savedButtons);
    renderer.setLevel(geo, level.sim.sectors.length);

    return { level, geo };
  }

  /**
   * Load a map and hand its geometry to the renderer. `carry` inherits the
   * player's inventory from the previous level — DOOM keeps weapons, ammo,
   * health and armour between levels; only keys and position reset.
   */
  function loadLevel(mapName: string, skill: number, carry?: PPlayer, opts: LevelOptions = {}): LevelState {
    const level = G_LoadLevel(wad, mapName, skill, carry, opts);

    return installLevel(level);
  }

  let skill = 2;
  let levelGen = 0; // bumped on every swap() so same-map restarts still trigger a wipe
  let didSecret = false;
  let autoAimEnabled = true;
  let crosshairEnabled = false;
  const mouse = new MouseControls();
  let cur = loadLevel(startMap, skill); // a level must exist before the first frame;
  // the title screen freezes it and the attract loop swaps it for the demo maps.
  statusBar.reset(cur.level.player);

  /** Switch levels. The renderer already released the old level's GPU resources
   *  when the new one's setLevel ran; here we just point at it, close/reset the
   *  automap (AM_Stop / AM_LevelInit), and cue music. */
  function swap(next: LevelState): void {
    levelGen++;
    cur = next;
    weaponRequest = null;
    interAdvance = false;
    deadAdvance = false;
    statusBar.reset(next.level.player);
    renderer.automap.resetLevel();
    // Reset active SFX channels & update E1M8 boss-map attenuation rule.
    S_Start(next.level.map.name);
    if (next.level.player.mo) S_UpdateSounds(next.level.player.mo);
    next.level.player.autoAim = autoAimEnabled;
    next.level.player.pitch = 0;
    mouse.clearAccumulators();
    // Every level (in play OR a demo) plays its own track (with E4M1..E4M9 spmus fallback).
    S_ChangeMusic(levelMusicFor(next.level.map.name, hasLump), true);
  }

  // Game mode. 'play' runs the sim; 'intermission' shows the between-level
  // stats and waits for a key; the player keeps ticking while dead so the world
  // stays live behind the "press fire" prompt.
  let mode: GameMode = 'title';
  const pause = new PauseController(performance.now());
  // Identifies "which screen" we're showing; when it changes, melt to the new one.
  let lastScreenKey = '';

  // Dev-only affordances for headless render checks, all no-ops unless ?dev is
  // in the URL. `?magenta` clears to magenta so geometry seams (uncovered
  // pixels) are unmistakable; window.__dev.warp drops the player at an exact
  // spot/angle so a screenshot always frames the same view.
  const devParams = new URLSearchParams(location.search);
  const devMagenta = devParams.has('magenta');
  const devPlayerPos = devParams.has('playerpos'); // overlay live X/Y/angle
  if (devParams.has('dev') && devParams.has('nostats')) {
    stats.dom.style.display = 'none';
  }
  let devFrozen = false; // when a dev warp holds the player still for a screenshot

  // The attract loop, exactly as the shipping game (d_main.c D_DoAdvanceDemo).
  // Shareware order: title screen -> DEMO1 -> credits -> DEMO2 -> title -> DEMO3,
  // then wrap. All three play frame-exact against vanilla (verified tic-for-tic
  // by tools/doomref); the early-out below is just belt-and-braces.
  let demoSeq = -1;                    // advanceDemo() bumps to 0 first
  let pageName = 'TITLEPIC';           // the full-screen graphic shown in 'title'
  let pageTic = 0;                     // tics until the page auto-advances
  let demo: ReturnType<typeof readDemo> | null = null;
  let demoTic = 0;

  function showPage(name: string, tics: number): void {
    renderer.automap.stop();
    pageName = name;
    pageTic = tics;
    mode = 'title';
    S_Start(); // stop lingering SFX from any finished demo
    // Vanilla d_main.c: TITLEPIC plays D_INTROA (OPL preferred, fallback D_INTRO)
    // non-looping; CREDIT does not restart music so New Game starts D_E1M1 cleanly.
    if (name === 'TITLEPIC') {
      S_ChangeMusic(titleMusicFor(hasLump), false);
    }
  }
  function playDemo(n: number): boolean {
    const demoName = `DEMO${n}`;
    if (wad.checkNumForName(demoName) < 0) return false;
    try {
      const parsed = readDemo(wad, demoName);
      const mapName = `E${parsed.episode}M${parsed.map}`;
      if (wad.checkNumForName(mapName) < 0) return false;
      demo = parsed;
      demoTic = 0;
      swap(loadLevel(mapName, demo.skill, undefined, {
        fastMonsters: demo.fastParm,
        respawnMonsters: demo.respawnParm,
        noMonsters: demo.noMonsters,
      }));
      // Attract demos are recorded against vanilla DOOM: always keep auto-aim ON and level pitch.
      cur.level.player.autoAim = true;
      cur.level.player.pitch = 0;
      mode = 'attract';
      return true;
    } catch (err) {
      console.warn(`Skipping ${demoName}:`, err);
      demo = null;
      return false;
    }
  }
  function advanceDemo(): void {
    const period = hasDemo4 ? 7 : 6;
    for (let attempt = 0; attempt < period; attempt++) {
      demoSeq = (demoSeq + 1) % period;
      const step = attractStep(demoSeq, hasHelp2, hasDemo4);
      if (step.kind === 'page') {
        const lump = hasLump(step.name) ? step.name : (hasLump('TITLEPIC') ? 'TITLEPIC' : 'CREDIT');
        showPage(lump, step.tics);
        return;
      }
      if (playDemo(step.num)) return;
    }
    showPage(hasLump('TITLEPIC') ? 'TITLEPIC' : 'CREDIT', 170);
  }
  let pendingMap = '';                 // where the intermission leads
  let pendingFinale = false;           // after the E1M8 tally, roll the finale
  let interAdvance = false;
  let deadAdvance = false;

  /** Parse "E1M3" -> 1-based episode index 1. */
  const episodeIndex = (name: string): number => parseInt(name.slice(1, 2), 10) || 1;
  /** Parse "E1M3" -> 0-based level index 2. */
  const levelIndex = (name: string): number => (parseInt(name.slice(3), 10) || 1) - 1;

  function enterIntermission(secret: boolean): void {
    renderer.automap.stop();
    const p = cur.level.player;
    const finished = cur.level.map.name;
    if (/^E\dM9$/i.test(finished)) didSecret = true;
    pendingMap = nextMapName(finished, secret);
    intermission.start({
      episode: episodeIndex(finished),
      last: levelIndex(finished),
      next: levelIndex(pendingMap),
      kills: intermissionPercent(p.killCount, cur.level.totalKills),
      items: intermissionPercent(p.itemCount, cur.level.totalItems),
      secret: intermissionPercent(p.secretCount, cur.level.totalSecret),
      time: Math.floor(P_LevelTime() / TICRATE),
      par: parTimeForMap(finished),
      episodeEnd: /M8$/i.test(finished) && !secret,
      didsecret: didSecret,
    });
    pause.setUserPaused(false, performance.now());
    mode = 'intermission';
    releasePointerLock();
    S_Start(); // stop lingering world SFX on level exit
    S_ChangeMusic(intermissionMusicFor(hasLump), true);
  }

  /** The player is dead. Fire/use restarts the CURRENT level pistol-start. */
  function respawn(): void {
    pause.setUserPaused(false, performance.now());
    clearInput();
    swap(loadLevel(cur.level.map.name, skill)); // no carry — you lose it all
    mode = 'play';
    pause.clock.freeze(performance.now());
  }

  // --- console -------------------------------------------------------------
  // DOOM proper had typed cheat codes (iddqd, idclev), not a console — but a
  // console is friendlier for testing. Backtick toggles it.
  let consoleOpen = false;
  let consoleText = '';
  const consoleLog: string[] = ['webgpu-doom console. try: god, noclip, warp E1M3, give, kill'];

  /** Render Pack / greeting console commands. Returns false for anything else. */
  const runPackCommand = import.meta.LITE || !renderPacks ? null : (verb: string, cmd: string, raw: string): boolean => {
    switch (verb) {
      case 'pack':
      case 'renderpack': {
        const requested = cmd.slice(verb.length).trim();
        if (!requested) {
          const ids = renderPacks.list().map((pk) => pk.id).join(', ');
          consoleLog.push(`render pack: ${renderPacks.activeId} [${ids}]`);
          return true;
        }
        if (requested === 'next' || requested === 'cycle') {
          void renderPacks.cycle().then((ok) => {
            if (ok) persistRenderPackSelection();
            consoleLog.push(ok ? `render pack: ${renderPacks.activePack.label}` : (renderPacks.error ?? 'render pack failed'));
            while (consoleLog.length > 6) consoleLog.shift();
          });
          consoleLog.push('switching render pack...');
          return true;
        }
        const match = renderPacks.registry.find(requested);
        if (!match) {
          const ids = renderPacks.list().map((pk) => pk.id).join(', ');
          consoleLog.push(`unknown pack: ${requested} [${ids}]`);
          return true;
        }
        void renderPacks.select(match.id).then((ok) => {
          if (ok) persistRenderPackSelection();
          consoleLog.push(ok ? `render pack: ${renderPacks.activePack.label}` : (renderPacks.error ?? 'render pack failed'));
          while (consoleLog.length > 6) consoleLog.shift();
        });
        consoleLog.push(`loading render pack ${match.label}...`);
        return true;
      }
      case 'greeting': {
        const rawGreeting = raw.trim().slice(verb.length).trim();
        customHolidayGreeting = rawGreeting ? sanitizeHolidayGreeting(rawGreeting) : null;
        syncHolidayVisuals();
        consoleLog.push(customHolidayGreeting ? `holiday greeting: ${customHolidayGreeting}` : 'holiday greeting reset to default');
        return true;
      }
      default:
        return false;
    }
  };

  function runConsole(raw: string): void {
    const cmd = raw.trim().toLowerCase();
    if (!cmd) return;
    consoleLog.push(`> ${cmd}`);
    const [verb, arg] = cmd.split(/\s+/);
    const p = cur.level.player;
    switch (verb) {
      case 'god':
        p.cheatGod = !p.cheatGod;
        if (p.cheatGod) { p.health = Math.max(p.health, 100); if (p.mo) p.mo.health = p.health; }
        consoleLog.push(`god mode ${p.cheatGod ? 'ON' : 'off'}`);
        break;
      case 'noclip':
        p.cheatNoClip = !p.cheatNoClip;
        if (p.mo) p.mo.flags = p.cheatNoClip ? p.mo.flags | MF.MF_NOCLIP : p.mo.flags & ~MF.MF_NOCLIP;
        consoleLog.push(`noclip ${p.cheatNoClip ? 'ON' : 'off'}`);
        break;
      case 'warp':
      case 'map': {
        const name = (arg ?? '').toUpperCase();
        if (/^E\dM\d$/.test(name) && wad.checkNumForName(name) >= 0) {
          pause.setUserPaused(false, performance.now());
          swap(loadLevel(name, skill, p));
          mode = 'play';
          pause.clock.freeze(performance.now());
          consoleLog.push(`warped to ${name}`);
        } else consoleLog.push(`no such map: ${arg}`);
        break;
      }
      case 'give':
        for (let i = 0; i < WP.wp_nochange; i++) {
          if (isWeaponAvailableInWad(wad, i)) p.weaponOwned[i] = true;
        }
        p.ammo = p.maxAmmo.map((m) => m);
        for (let i = 0; i < 6; i++) p.cards[i] = true;
        p.armorPoints = 200; p.armorType = 2;
        consoleLog.push('gave all weapons, ammo, keys, armour');
        break;
      case 'kill': {
        let n = 0;
        for (const sec of cur.level.sim.sectors) {
          for (let m = sec.thingList; m; m = m.snext) {
            if ((m.flags & MF.MF_COUNTKILL) && m.health > 0) { m.health = 0; P_KillMobj(null, m); n++; }
          }
        }
        consoleLog.push(`killed ${n} monsters`);
        break;
      }
      case 'skill': {
        const parsed = parseInt(arg ?? '2', 10);
        skill = Number.isNaN(parsed) ? 2 : Math.max(0, Math.min(4, parsed));
        consoleLog.push(`skill = ${skill} (applies on next level load)`);
        break;
      }
      case 'freecam': {
        const mo = p.mo;
        if (mo) {
          freeCam.toggle([mo.x / FRACUNIT, p.viewZ / FRACUNIT, mapYToWorldZ(mo.y / FRACUNIT)],
            (mo.angle / 4294967296) * Math.PI * 2);
          if (freeCam.active && document.pointerLockElement !== canvas) void canvas.requestPointerLock();
        }
        consoleLog.push(`free camera ${freeCam.active ? 'ON — WASD move, mouse look, Q/E down/up, Shift fast' : 'off'}`);
        consoleOpen = false; // close the console so WASD reaches the camera immediately
        break;
      }
      default:
        if (!runPackCommand?.(verb, cmd, raw)) consoleLog.push(`unknown: ${verb}`);
    }
    while (consoleLog.length > 6) consoleLog.shift();
  }

  // Transient pickup/HUD message shown at the top of the screen (HU_MSGTIMEOUT).
  let hudMsg = '';
  let lastHudMsg = '';
  let hudMsgTimer = 0;
  const HUD_MSG_MS = 4000;
  function showHudMessage(msg: string, force = false): void {
    if (!force && !messagesEnabled) return;
    hudMsg = msg;
    lastHudMsg = msg;
    hudMsgTimer = HUD_MSG_MS;
  }

  let dismissEndoom: (() => void) | null = null;

  // Options state the in-game menu and top web UI drive (persisted in localStorage),
  // plus persistent browser save slots (scoped per custom WAD so Shareware and
  // Ultimate DOOM saves never overwrite each other).
  const saveStorage = scopeSaveStorage(defaultSaveStorage(), wadInfo.saveScopeKey);
  let loadSerial = 0;
  let messagesEnabled = true;
  let screenSize = 7;
  let statusBarVisible = true;
  const input = new InputState();
  let controlsUi: ControlsUIHandle | null = null;
  let mobileConfigUi: MobileConfigHandle | null = null;
  let controlsCustomized = false;

  // --- persisted user preferences (preferences.ts) --------------------------
  // Controls (mouse, mouselook, auto-aim, crosshair, Always Run) are restored
  // into the engine BEFORE the menu and the Controls panel are built, so the
  // live state, the in-game Options slider and every DOM control agree from the
  // first frame. Nothing is written back until the user touches a control
  // (`prefsReady` gates the writes so the construction-time hook pushes below
  // never echo the just-loaded values into storage).
  let prefsReady = false;
  const currentControlsPrefs = (): ControlsPrefs => ({
    alwaysRun: input.alwaysRun,
    mouseSens: mouse.sensitivity,
    mouseMove: mouse.mouseMove,
    verticalLook: mouse.verticalLook,
    invertMouseY: mouse.invertY,
    autoAim: autoAimEnabled,
    crosshair: crosshairEnabled,
  });
  function applyControlsPrefs(p: ControlsPrefs): void {
    input.setAlwaysRun(p.alwaysRun);
    mouse.setSensitivity(p.mouseSens);
    // Vertical look and mouse forward/back are mutually exclusive in MouseControls.
    if (p.verticalLook) mouse.setVerticalLook(true);
    else mouse.setMouseMove(p.mouseMove);
    mouse.setInvertY(p.invertMouseY);
    autoAimEnabled = p.autoAim;
    crosshairEnabled = p.crosshair;
    // Attract demos always run with vanilla auto-aim (see playDemo); live play follows the preference.
    if (mode !== 'attract') cur.level.player.autoAim = autoAimEnabled;
    cur.level.player.pitch = 0;
  }
  // The lite build has no Controls panel, so it honours only the sensitivity (the
  // in-game Options slider) and leaves the other pages' stored choices alone.
  function persistControls(): void {
    if (!prefsReady) return;
    saveControlsPrefs(import.meta.LITE
      ? { ...loadControlsPrefs(), mouseSens: mouse.sensitivity }
      : currentControlsPrefs());
  }
  const controlsPrefs = import.meta.LITE
    ? { ...DEFAULT_CONTROLS_PREFS, mouseSens: loadControlsPrefs().mouseSens }
    : loadControlsPrefs();
  applyControlsPrefs(controlsPrefs);

  let touchPrefs: TouchPrefs = import.meta.LITE ? DEFAULT_TOUCH_PREFS : loadTouchPrefs();
  let touchUrlOverride: TouchMode | null = import.meta.LITE ? null : parseTouchModeFromSearch(location.search);
  const effectiveTouchMode = (): TouchMode => touchUrlOverride ?? touchPrefs.mode;
  function persistTouchPrefs(): void {
    if (!import.meta.LITE && prefsReady) saveTouchPrefs(touchPrefs);
  }
  const touchInput = import.meta.LITE ? null : new TouchInputState();
  const touchDetector = import.meta.LITE ? null : createTouchDetector({ mode: effectiveTouchMode() });

  // Automap Follow Mode (F) / Grid (G) are display-only toggles; restore them
  // and persist only when the user flips one.
  let lastAutomapPrefs: AutomapPrefs = loadAutomapPrefs();
  renderer.automap.setFollowMode(lastAutomapPrefs.followMode);
  renderer.automap.setGrid(lastAutomapPrefs.grid);
  function persistAutomapPrefs(): void {
    const next: AutomapPrefs = { followMode: renderer.automap.followMode, grid: renderer.automap.grid };
    if (next.followMode === lastAutomapPrefs.followMode && next.grid === lastAutomapPrefs.grid) return;
    lastAutomapPrefs = next;
    saveAutomapPrefs(next);
  }

  // A user-chosen Render Pack (selector or console) is remembered together with
  // the Water/Liquid PBR state it resulted in, so a refresh restores exactly what
  // the user last saw (including a manual Water PBR OFF inside a PBR pack).
  function persistRenderPackSelection(): void {
    if (!import.meta.LITE && renderPacks) {
      saveRenderPackPref(renderPacks.activeId);
      if (renderer.postProcess) saveWaterPbrPreference(renderer.postProcess.isWaterPbrEnabled());
    }
  }

  function saveCurrentGame(slot: number, description: string): boolean {
    if (mode !== 'play' || cur.level.player.state !== PST_LIVE || cur.level.player.health <= 0) {
      return false;
    }
    const data = P_SerializeGame(cur.level, skill, description);
    if (!saveToSlot(saveStorage, slot, data)) return false;
    cur.level.player.message = 'GAME SAVED.';
    return true;
  }

  function loadSavedGame(slot: number): boolean {
    const data = loadFromSlot(saveStorage, slot, wad);
    if (!data) return false;
    try {
      const restored = P_DeserializeGame(wad, data);
      skill = restored.skill;
      demo = null;
      devFrozen = false;
      deadAdvance = false;
      interAdvance = false;
      pause.setUserPaused(false, performance.now());
      clearInput();
      if (renderer.automap.active) renderer.automap.toggle();
      swap(installLevel(restored.level, restored.buttons));
      mode = 'play';
      pause.clock.freeze(performance.now());
      hudMsg = '';
      hudMsgTimer = 0;
      loadSerial++;
      return true;
    } catch {
      return false;
    }
  }
  const menu = new Menu({
    newGame: (chosen, ep = 1) => {
      skill = chosen;
      didSecret = false;
      demo = null;                    // leave the attract demo
      pause.setUserPaused(false, performance.now());
      clearInput();
      swap(loadLevel(`E${ep}M1`, skill)); // fresh player, no carry
      mode = 'play';
      pause.clock.freeze(performance.now());
      menu.close();
    },
    onActiveChange: (active) => {
      const { shouldExitPointerLock, shouldClearInput } = pause.onMenuActiveChange(active, performance.now());
      if (shouldClearInput) clearInput();
      if (shouldExitPointerLock) releasePointerLock();
      if (!active) input.clearMouse();
    },
    endGame: () => {
      didSecret = false;
      pause.setUserPaused(false, performance.now());
      clearInput();
      demo = null;
      releasePointerLock();
      demoSeq = -1;
      advanceDemo();
    },
    quitGame: () => {
      didSecret = false;
      pause.setUserPaused(false, performance.now());
      clearInput();
      demo = null;
      releasePointerLock();
      S_StopMusic();
      demoSeq = -1;
      advanceDemo();
      if (wad.checkNumForName('ENDOOM') >= 0) {
        dismissEndoom?.();
        dismissEndoom = showEndoomOverlay(wad.lump('ENDOOM'), () => {
          dismissEndoom = null;
          demoSeq = -1;
          advanceDemo();
        });
      }
    },
    isInGame: () => mode === 'play' || mode === 'intermission' || mode === 'finale',
    hasEpisode: (ep) => wad.checkNumForName(`E${ep}M1`) >= 0,
    hasLump: (name) => wad.checkNumForName(name) >= 0,
    setSfxVolume: (v) => audio.setSfxVolume(v),
    setMusicVolume: (v) => audio.setMusicVolume(v),
    setScreenSize: (sz) => { screenSize = sz; statusBarVisible = sz < 8; },
    setStatusBar: (visible) => { statusBarVisible = visible; },
    setMessages: (on) => { messagesEnabled = on; },
    setGamma: (level) => renderer.setGamma(level),
    setMouseSens: (v) => {
      mouse.setSensitivity(v);
      controlsUi?.sync();
      persistControls();
    },
    showMessage: (msg, force) => showHudMessage(msg, force),
    onOptionsChange: (opts) => saveOptions(opts),
    canSave: () => mode === 'play' && cur.level.player.state === PST_LIVE && cur.level.player.health > 0,
    getSaveSlots: () => listSaveSlots(saveStorage).map((m) => m?.description ?? null),
    saveGame: (slot, description) => saveCurrentGame(slot, description),
    loadGame: (slot) => loadSavedGame(slot),
    onOpen: () => {
      clearInput();
      releasePointerLock();
    },
    useHolidayBanner: () => holidayBannerActive,
  }, { ...loadOptions(), mouseSens: controlsPrefs.mouseSens });

  controlsUi = import.meta.LITE ? null : wireControlsUI(canvas, {
    getState: currentControlsPrefs,
    setAlwaysRun: (on) => {
      input.setAlwaysRun(on);
      controlsUi?.sync();
      persistControls();
    },
    setMouseSens: (v) => {
      mouse.setSensitivity(v);
      menu.syncMouseSens(mouse.sensitivity);
      controlsUi?.sync();
      persistControls();
    },
    setMouseMove: (on) => {
      mouse.setMouseMove(on);
      if (!mouse.verticalLook) cur.level.player.pitch = 0;
      controlsUi?.sync();
      persistControls();
    },
    setVerticalLook: (on) => {
      mouse.setVerticalLook(on);
      if (!mouse.verticalLook) cur.level.player.pitch = 0;
      controlsUi?.sync();
      persistControls();
    },
    setInvertMouseY: (on) => {
      mouse.setInvertY(on);
      controlsUi?.sync();
      persistControls();
    },
    setAutoAim: (on) => {
      autoAimEnabled = on;
      if (mode !== 'attract') cur.level.player.autoAim = on;
      controlsUi?.sync();
      persistControls();
    },
    setCrosshair: (on) => {
      crosshairEnabled = on;
      controlsUi?.sync();
      persistControls();
    },
    resetDefaults: () => {
      applyControlsPrefs({ ...DEFAULT_CONTROLS_PREFS });
      menu.syncMouseSens(mouse.sensitivity);
      touchPrefs = { ...DEFAULT_TOUCH_PREFS };
      touchUrlOverride = null;
      touchDetector!.setMode(touchPrefs.mode);
      touchControls!.applyPrefs(touchPrefs);
      controlsUi?.sync();
      // Reset is an explicit choice: persist the defaults so a refresh does not
      // resurrect the old settings.
      persistControls();
      persistTouchPrefs();
    },
    touch: {
      getState: () => ({ ...touchPrefs }),
      getStatus: () => ({ active: touchDetector!.isActive(), urlOverride: touchUrlOverride }),
      setMode: (nextMode) => {
        touchUrlOverride = null;
        touchPrefs = { ...touchPrefs, mode: nextMode };
        touchDetector!.setMode(nextMode);
        controlsUi?.sync();
        persistTouchPrefs();
      },
      setOpacity: (opacity) => {
        touchPrefs = { ...touchPrefs, opacity };
        touchControls!.applyPrefs(touchPrefs);
        controlsUi?.sync();
        persistTouchPrefs();
      },
      setLeftHanded: (leftHanded) => {
        touchPrefs = { ...touchPrefs, leftHanded };
        touchControls!.applyPrefs(touchPrefs);
        controlsUi?.sync();
        persistTouchPrefs();
      },
    },
  }, {
    onSync: (custom) => {
      controlsCustomized = custom;
      mobileConfigUi?.syncStatus();
    },
  });

  const weaponAvailable = (wp: number): boolean => isWeaponAvailableInWad(wad, wp);

  const touchControls = import.meta.LITE || !touchInput || !touchDetector ? null : wireTouchControls(canvas, {
    touchInput,
    isForcedOn: () => touchDetector.isForcedOn(),
    notifyTouchActivity: () => touchDetector.notifyTouchActivity(),
    unlockAudio: () => audio.unlock(),
    addLookDelta: (dx, dy) => {
      if (mode !== 'play' || menu.active || consoleOpen || freeCam.active || devFrozen) return;
      if (pause.isPaused(mode, menu.active) || cur.level.player.state === PST_DEAD) return;
      touchInput.addLookDelta(dx, dy, mouse.sensitivity, mouse.verticalLook, mouse.invertY);
    },
    openMenu: () => {
      if (!menu.active) menu.open();
    },
    toggleMenu: () => {
      if (menu.active) menu.key('Escape', undefined, renderer.patchOf);
      else menu.open();
    },
    sendMenuKey: (code, keyChar) => {
      menu.key(code, keyChar, renderer.patchOf);
      if (menu.active) weaponRequest = null;
    },
    menuPointerDown: (vx, vy) => {
      menu.pointerDown(vx, vy, 0, renderer.patchOf);
    },
    menuPointerDrag: (vx, vy) => {
      menu.pointerDrag(vx, vy, renderer.patchOf);
    },
    commitSaveName: (name) => {
      menu.commitSaveString(name, renderer.patchOf);
    },
    cancelSaveName: () => {
      menu.cancelSaveString();
    },
    toggleAutomap: () => {
      if (mode === 'play' && !menu.active && !consoleOpen && cur.level.player.state !== PST_DEAD) {
        renderer.automap.toggle();
      }
    },
    automapKey: (code, down) => {
      if (renderer.automap.key(code, down, false)) {
        const msg = renderer.automap.consumeMessage();
        if (msg) cur.level.player.message = msg;
        persistAutomapPrefs();
      }
    },
    automapPan: (dxNdc, dyNdc) => {
      renderer.automap.panByNdc?.(dxNdc, dyNdc);
    },
    automapZoom: (factor) => {
      renderer.automap.zoomByFactor?.(factor);
    },
    selectWeaponSlot: (slot) => {
      if (mode !== 'play' || menu.active || consoleOpen || freeCam.active || cur.level.player.state === PST_DEAD) {
        return;
      }
      if (slot >= 0 && slot <= 6) weaponRequest = { slot };
    },
    cycleWeapon: (dir) => {
      if (mode !== 'play' || menu.active || consoleOpen || freeCam.active || cur.level.player.state === PST_DEAD) {
        return;
      }
      const weapon = findAdjacentWeapon(cur.level.player, dir, weaponAvailable, isShareware);
      if (weapon !== null) weaponRequest = { weapon };
    },
    advanceScreen: () => {
      if (mode === 'intermission' || mode === 'finale') interAdvance = true;
    },
    respawnPlayer: () => {
      if (mode === 'play' && cur.level.player.state === PST_DEAD && !menu.active && !consoleOpen) {
        deadAdvance = true;
      }
    },
    toggleSettings: () => {
      if (mobileConfigUi?.isMobileMode()) {
        mobileConfigUi.toggle();
        return;
      }
      if (!controlsUi) return;
      if (controlsUi.isOpen()) controlsUi.close(false);
      else controlsUi.open();
    },
  });
  if (!import.meta.LITE && touchControls && touchDetector) {
    touchControls.applyPrefs(touchPrefs);
    touchControls.setActive(touchDetector.isActive());
    touchDetector.onChange((isActive) => {
      touchControls.setActive(isActive);
      controlsUi?.sync();
    });
  }
  prefsReady = true;

  // --- input ---------------------------------------------------------------
  // Latched weapon-slot request (0..6 from Digit1..Digit7), drained on the next
  // 35Hz buildTicCmd() so quick taps shorter than one tic are never dropped and
  // holding 1 or 3 does not oscillate between fist/chainsaw or shotgun/SSG.
  // Touch Next/Previous weapon latches an exact weapon instead, since a slot
  // can't name one of a fist/chainsaw or shotgun/SSG pair (P_SelectWeapon
  // resolves those relative to the current weapon).
  let weaponRequest: { slot: number } | { weapon: number } | null = null;
  function clearInput(): void {
    input.clearHeld();
    mouse.clearAccumulators();
    touchControls?.clearHeld();
    touchInput?.clearHeld();
    weaponRequest = null;
    freeCam.clearKeys();
    renderer.automap.clearHeldKeys();
  }

  function releasePointerLock(): void {
    if (document.pointerLockElement === canvas) {
      pause.markProgrammaticUnlock();
      document.exitPointerLock();
    }
  }
  // Level warp (idclev), music change (idmus), automap reveal (iddt), and WAD
  // weapon availability for the cheat matcher.
  const cheatEnv: CheatEnv = {
    warp: (ep, map) => {
      const name = `E${ep}M${map}`;
      if (wad.checkNumForName(name) < 0) return false;
      if (renderer.automap.active) renderer.automap.toggle();
      pause.setUserPaused(false, performance.now());
      swap(loadLevel(name, skill));
      mode = 'play';
      pause.clock.freeze(performance.now());
      // Melt even when warping to the current map (e.g. idclev11 from E1M1),
      // and update lastScreenKey so frameBody preserves "Changing Level...".
      if (lastScreenKey !== '' && !devFrozen) renderer.requestWipe();
      lastScreenKey = `${mode}:${cur.level.map.name}:${pageName}`;
      cur.level.player.message = 'Changing Level...';
      return true;
    },
    music: (name) => {
      const resolved = name.startsWith('D_') ? levelMusicFor(name.slice(2), hasLump) : name;
      if (wad.checkNumForName(resolved) < 0) return false;
      S_ChangeMusic(resolved, true);
      return true;
    },
    revealMap: () => renderer.automap.cheatCycle(),
    skill: () => skill,
    weaponAvailable: (wp) => isWeaponAvailableInWad(wad, wp),
  };

  addEventListener('keydown', (e) => {
    if (isTextInputTarget(e.target)) return;
    // Allow OS/browser shortcuts (e.g. Cmd+R, Cmd+Tab, Ctrl+R, F12) through unmodified;
    // drop held keys on Meta so Cmd+Tab / Cmd+R can never stick movement.
    if (e.metaKey || isMetaKey(e.code)) {
      clearInput();
      return;
    }
    if (e.ctrlKey && e.code !== 'ControlLeft' && e.code !== 'ControlRight') return;
    if (isBrowserChord(e)) return;
    audio.unlock(); // browsers only allow audio to start from a user gesture
    // Holding a toggle key shouldn't rapidly flicker the menu, pause or console.
    if (e.repeat && (e.code === 'Escape' || e.code === 'Pause' || e.code === 'Backquote')) {
      e.preventDefault();
      return;
    }
    // Backtick toggles the console — never while typing a save name or reading a menu prompt.
    if (e.code === 'Backquote' && !menu.isTyping() && !menu.hasMessage()) {
      consoleOpen = !consoleOpen;
      consoleText = '';
      if (consoleOpen) { clearInput(); releasePointerLock(); }
      e.preventDefault();
      return;
    }
    if (consoleOpen) {
      if (e.code === 'Enter' && e.repeat) { e.preventDefault(); return; }
      if (e.code === 'Enter') { runConsole(consoleText); consoleText = ''; }
      else if (e.code === 'Backspace') consoleText = consoleText.slice(0, -1);
      else if (e.code === 'Escape') { consoleOpen = false; }
      else if (e.key.length === 1) consoleText += e.key;
      e.preventDefault();
      return;
    }

    // If exiting pointer lock just opened the menu on this Escape keypress, absorb
    // any trailing duplicate Escape keydown so the menu doesn't immediately close.
    if (e.code === 'Escape' && menu.active && pause.shouldSuppressDuplicateEscape(performance.now())) {
      e.preventDefault();
      return;
    }

    // Ignore held-key auto-repeat while a modal menu confirmation prompt is open
    // (e.g. holding Space to pick Nightmare! shouldn't immediately dismiss Y/N).
    if (menu.messageText !== null && e.repeat) { e.preventDefault(); return; }
    // The menu eats keys while open (and Esc / F1-F11 open/trigger it). Gameplay never sees them.
    if (menu.key(e.code, e.key, renderer.patchOf)) {
      if (menu.active) weaponRequest = null;
      e.preventDefault();
      return;
    }
    if (menu.active) return;
    // Any non-modifier key during the title/attract loop brings up the menu (DOOM's behaviour).
    if (mode === 'attract' || mode === 'title') {
      if (isModifierOnlyKey(e.code)) return;
      if (!e.repeat) menu.open();
      e.preventDefault();
      return;
    }

    // DOOM Pause key: toggles gameplay pause and shows M_PAUSE.
    if (e.code === 'Pause' && pause.toggleUserPause(mode, menu.active, performance.now())) {
      clearInput();
      e.preventDefault();
      return;
    }

    // Intermission, finale and death all wait for a single non-repeat "continue" press.
    if ((mode === 'intermission' || mode === 'finale') && (ADVANCE_KEYS.has(e.code) || (mode === 'finale' && e.code === 'KeyE'))) {
      if (!e.repeat) interAdvance = true;
      e.preventDefault();
      return;
    }
    if (freeCam.key(e.code, true)) { e.preventDefault(); return; } // free-cam eats WASD/Q/E/Shift
    if (pause.isPaused(mode, menu.active)) return;
    if (mode === 'play' && cur.level.player.state === PST_DEAD && RESTART_KEYS.has(e.code)) {
      if (!e.repeat) deadAdvance = true;
      e.preventDefault();
      return;
    }
    // Automap: Tab toggles it (ignore auto-repeat); +/-/0/F/G/M/C/arrows control it while open.
    if (mode === 'play' && e.code === 'Tab') {
      if (!e.repeat) renderer.automap.toggle();
      e.preventDefault();
      return;
    }
    // Cheat codes are watched only in live play (ignore auto-repeat and Alt/Ctrl chords).
    // Run before automap.key() so cheats containing F/M/C (idfa, idkfa, idclip, idclev, idmypos)
    // still match while the automap is open (matching vanilla ST_Responder before AM_Responder).
    if (mode === 'play' && !e.repeat && !freeCam.active && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const ch = cheatCharFromKeyEvent(e.key, e.code);
      if (ch) M_CheatKey(ch, cur.level.player, cheatEnv);
    }
    if (renderer.automap.key(e.code, true, e.repeat)) {
      const msg = renderer.automap.consumeMessage();
      if (msg) cur.level.player.message = msg;
      persistAutomapPrefs(); // F (Follow Mode) / G (Grid) are user preferences
      e.preventDefault();
      return;
    }
    // Screen size hotkeys (- / =) during gameplay (when automap is closed).
    if (mode === 'play' && (e.code === 'Minus' || e.code === 'NumpadSubtract')) {
      menu.adjustScreenSize(-1); e.preventDefault(); return;
    }
    if (mode === 'play' && (e.code === 'Equal' || e.code === 'NumpadAdd')) {
      menu.adjustScreenSize(1); e.preventDefault(); return;
    }
    // Enter in gameplay repeats the last HUD message (hu_stuff.c).
    if (mode === 'play' && (e.code === 'Enter' || e.code === 'NumpadEnter') && !e.repeat) {
      if (lastHudMsg) { hudMsg = lastHudMsg; hudMsgTimer = HUD_MSG_MS; }
      e.preventDefault();
      return;
    }
    const weaponSlot = weaponSlotForGameplay(e, {
      mode,
      menuActive: menu.active,
      consoleOpen,
      freeCamActive: freeCam.active,
      playerDead: cur.level.player.state === PST_DEAD,
    });
    if (weaponSlot !== null) {
      weaponRequest = { slot: weaponSlot };
      e.preventDefault();
    }
    input.keyDown(e.code);
    if (PREVENT_DEFAULT_KEYS.has(e.code) || shouldPreventGameKeyDefault(e, 'keydown')) {
      e.preventDefault();
    }
  });
  addEventListener('keyup', (e) => {
    if (isMetaKey(e.code)) {
      clearInput();
      return;
    }
    renderer.automap.key(e.code, false);
    freeCam.key(e.code, false);
    input.keyUp(e.code);
    if (!isTextInputTarget(e.target) && shouldPreventGameKeyDefault(e, 'keyup')) e.preventDefault();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearInput();
  });
  // Left mouse fires; it ALSO grabs the pointer on first click. Right mouse
  // uses (matching DOOM's mouse2 = use) and respawns when dead.
  const canvasToVirtual = (e: MouseEvent): [number, number] =>
    clientToVirtualHud(e.clientX, e.clientY, canvas.getBoundingClientRect(), statusBarVisible);
  canvas.addEventListener('mousemove', (e) => {
    if (!menu.active) return;
    if (touchDetector?.wasRecentTouch() || touchDetector?.isActive()) return;
    const [vx, vy] = canvasToVirtual(e);
    menu.pointerMove(vx, vy, renderer.patchOf);
  });
  canvas.addEventListener('mousedown', async (e) => {
    // Ignore compatibility mouse events synthesized after touch, and do not
    // request pointer lock while touch controls own canvas input.
    if (touchDetector?.wasRecentTouch() || touchDetector?.isActive()) return;
    if (isTextInputTarget(document.activeElement)) (document.activeElement as HTMLElement).blur();
    audio.unlock();
    // Never grab pointer lock or fire behind an open menu; route clicks to menu items/sliders.
    if (menu.active) {
      const [vx, vy] = canvasToVirtual(e);
      menu.pointerDown(vx, vy, e.button, renderer.patchOf);
      return;
    }
    if (consoleOpen) return;
    // On intermission or finale, a click advances/skips; don't grab the pointer.
    if (mode === 'intermission' || mode === 'finale') { interAdvance = true; return; }
    // On title/credits/attract screens, clicking opens the menu instead of grabbing pointer lock.
    if (mode === 'title' || mode === 'attract') { menu.open(); return; }
    // Right mouse button = DOOM mouse2 (BT_USE) triggers death respawn (P_DeathThink).
    if (e.button === 2 && mode === 'play' && cur.level.player.state === PST_DEAD) {
      deadAdvance = true;
      if (document.pointerLockElement === canvas) input.setMouseButton(2, true);
      return;
    }
    if (pause.isPaused(mode, menu.active) && !freeCam.active) return;
    if (document.pointerLockElement !== canvas) {
      try { await canvas.requestPointerLock({ unadjustedMovement: true }); }
      catch { canvas.requestPointerLock(); }
      return; // the grabbing click doesn't also fire
    }
    if (pause.isPaused(mode, menu.active)) return;
    input.setMouseButton(e.button, true);
  });
  addEventListener('mouseup', (e) => {
    input.setMouseButton(e.button, false);
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  // Browsers consume the first Escape press to exit pointer lock without firing
  // a keydown event. Catch the unlock here so the menu opens and pauses gameplay
  // immediately instead of leaving the player exposed with no mouse look.
  document.addEventListener('pointerlockchange', () => {
    const nowLocked = document.pointerLockElement === canvas;
    const reaction = pause.handlePointerLockChange(nowLocked, {
      mode,
      menuActive: menu.active,
      consoleOpen,
    }, performance.now());
    if (reaction.shouldClearInput || !nowLocked) clearInput();
    if (reaction.shouldExitPointerLock) document.exitPointerLock();
    if (reaction.shouldOpenMenu) menu.open();
  });
  addEventListener('blur', () => clearInput());

  // Mouse motion accumulates between tics, then drains into the ticcmd (turning
  // normally, or strafing while Alt/Option is held, plus original DOOM forward/back
  // movement or vertical mouselook pitch) — the sim only sees input 35 times a
  // second regardless of mouse polling rate.
  addEventListener('mousemove', (e) => {
    if (menu.active) return;
    if (document.pointerLockElement !== canvas) return;
    if (menu.active || consoleOpen) return;
    if (freeCam.active) {
      if (Math.abs(e.movementX) > MOUSE_SPIKE_PX || Math.abs(e.movementY) > MOUSE_SPIKE_PX) return; // cursor warp, not a hand
      freeCam.mouse(e.movementX, e.movementY);
      return;
    }
    if (mode !== 'play' || pause.isPaused(mode, menu.active) || devFrozen) return;
    if (cur.level.player.state === PST_DEAD) return;
    mouse.onMouseMove(e.movementX, e.movementY);
  });

  /** g_game.c G_BuildTiccmd. */
  function buildTicCmd(): void {
    const player = cur.level.player;
    const cmd = player.cmd;
    if (freeCam.active) { weaponRequest = null; }
    // Keyboard movement/turning, Alt-strafe, fire/use (mouse X is owned by MouseControls below).
    input.buildTicCmd(cmd, freeCam.active, 0);
    if (freeCam.active) {
      mouse.clearAccumulators();
      return;
    }
    if (weaponRequest !== null) {
      if ('slot' in weaponRequest) cmd.buttons |= encodeWeaponChangeButton(weaponRequest.slot);
      else P_SetPendingWeapon(player, weaponRequest.weapon);
      weaponRequest = null;
    }

    // Drain accumulated mouse motion: horizontal turn (or strafe while Alt/Option is
    // held, vanilla's 1:4 strafe-to-turn ratio), and either original DOOM
    // forward/back movement or vertical mouselook pitch.
    const delta = mouse.drainTic(MAX_PL_MOVE);
    const touchDelta = import.meta.LITE || !touchInput ? NO_TOUCH_DELTA : touchInput.drainTic({
      alwaysRun: input.alwaysRun,
      mouseSens: mouse.sensitivity,
      verticalLook: mouse.verticalLook,
      invertMouseY: mouse.invertY,
      maxForward: MAX_PL_MOVE,
    });
    if (input.isStrafeHeld()) {
      cmd.sideMove = Math.max(-MAX_PL_MOVE, Math.min(MAX_PL_MOVE, cmd.sideMove - Math.round(delta.angleTurn / 4)));
    } else {
      cmd.angleTurn = Math.max(-32768, Math.min(32767, cmd.angleTurn + delta.angleTurn));
    }
    cmd.angleTurn = Math.max(-32768, Math.min(32767, cmd.angleTurn + touchDelta.angleTurn));
    cmd.forwardMove = Math.max(-MAX_PL_MOVE, Math.min(MAX_PL_MOVE, cmd.forwardMove + delta.forwardMove + touchDelta.forwardMove));
    cmd.sideMove = Math.max(-MAX_PL_MOVE, Math.min(MAX_PL_MOVE, cmd.sideMove + touchDelta.sideMove));
    if (touchDelta.fire) cmd.buttons |= BT_ATTACK;
    if (touchDelta.use) cmd.buttons |= BT_USE;
    if (mouse.verticalLook) {
      player.pitch = clampPitch(player.pitch + delta.pitchDelta + touchDelta.pitchDelta);
    } else {
      player.pitch = 0;
    }
  }
  // --- moving sectors ------------------------------------------------------
  // The playsim moves sector heights in fixed_t and can swap floor/ceiling
  // flats dynamically (e.g. rising nukage bridges). Mirror both back into the
  // renderer map and rebuild only when something actually changed.
  function syncSectorHeights(): boolean {
    return syncMapSectors(cur.level.sim.sectors, cur.level.map.sectors);
  }

  function rebuildGeometry(): void {
    cur.geo = buildLevelGeometry(wad, cur.level.map, wallTex, surfaceMeta);
    // The texture->layer assignment is stable across rebuilds (buildLevelGeometry
    // pre-registers every texture in fixed sidedef/sector order), so the atlas
    // uploaded at load stays valid — only the vertices change.
    renderer.updateGeometry(cur.geo);
  }

  // --- sprites -------------------------------------------------------------
  const missingWarned = new Set<number>();

  function buildSprites(viewX: number, viewY: number): { opaqueCount: number; fuzzCount: number } {
    return buildSpriteList(
      cur.level.sim.sectors,
      spriteDefs,
      wad,
      (name) => renderer.spriteLayerOf(name),
      viewX,
      viewY,
      instances,
      MAX_SPRITES,
      (lump, name) => {
        // A frame with no atlas layer used to just vanish — which reads as
        // flicker, not as a bug. Say so once per lump instead.
        if (!missingWarned.has(lump)) {
          missingWarned.add(lump);
          console.warn(`sprite lump ${name} has no atlas layer — frame will not draw`);
        }
      },
    );
  }

  // --- frame ---------------------------------------------------------------
  const onViewportResize = (): void => {
    renderer.resize();
    touchControls?.clearHeld();
  };
  addEventListener('resize', onViewportResize);
  addEventListener('orientationchange', onViewportResize);
  window.visualViewport?.addEventListener('resize', () => renderer.resize());

  let menuTicAcc = 0; // dedicated 35Hz accumulator for M_Ticker (skull blink)
  let finaleTicAcc = 0; // dedicated 35Hz accumulator for F_Ticker (finale crawl)
  // Per-frame scratch the renderer uploads: live sector light and the animated-
  // flat/texture redirect. Reallocated when the level's sector/layer count changes.
  let sectorLight = new Float32Array(0);
  let texTrans = new Uint32Array(0);

  const frame = (now: number): void => {
      stats.begin();
    // The body has several early `return`s (a demo ends, the player dies, a
    // screen advances). Those must NOT stop the animation loop — reschedule in
    // `finally` no matter how the body exits. (Returning without rescheduling
    // was the "freezes, no error, page still responsive" bug: the loop simply
    // stopped being queued.)
    try {
      frameBody(now);
    } finally {
      stats.end();
      requestAnimationFrame(frame);
    }
  };

  let lastSoundPaused = false;
  const frameBody = (now: number): void => {
    const nowSoundPaused = pause.isPaused(mode, menu.active);
    if (nowSoundPaused !== lastSoundPaused) {
      lastSoundPaused = nowSoundPaused;
      if (nowSoundPaused) S_PauseSound();
      else S_ResumeSound();
    }
    // Fixed-step sim. Freeze while paused (menu in play, Pause key, toolbar pause),
    // during a screen melt, on the finale screen, or during a dev warp; draining
    // the accumulator ensures resuming never fast-forwards with a dt spike.
    const simFrozen = pause.isSimFrozen({
      mode,
      menuActive: menu.active,
      melting: renderer.isMelting(),
      devFrozen,
    });
    const wipeDt = pause.clock.beginFrame(now, simFrozen);
    const player = cur.level.player;

    // Consume any new pickup message (the sim just sets a string); show it for a
    // few seconds, then let it fade (paused or melting gameplay freezes the fade too).
    if (player.message) { showHudMessage(player.message, false); player.message = ''; }
    if (!pause.isPaused(mode, menu.active) && !renderer.isMelting() && hudMsgTimer > 0) {
      hudMsgTimer -= wipeDt;
    }

    // Advance menu skull animation at vanilla 35Hz regardless of monitor refresh rate.
    if (!renderer.isMelting()) {
      menuTicAcc += wipeDt;
      while (menuTicAcc >= MS_PER_TIC) {
        menuTicAcc -= MS_PER_TIC;
        menu.tick();
      }
    }

    if (simFrozen) {
      // Finale: authentic FLOOR4_8 typewriter ticks at 35Hz when not blocked by menu/melt/toolbar pause.
      if (mode === 'finale' && !menu.active && !pause.isToolbarPaused() && !renderer.isMelting()) {
        if (interAdvance) { interAdvance = false; finale.advance(); }
        finaleTicAcc += wipeDt;
        while (finaleTicAcc >= MS_PER_TIC) {
          finaleTicAcc -= MS_PER_TIC;
          finale.tick();
        }
        if (finale.consumeWipe()) renderer.requestWipe();
        const nextFinaleMusic = finale.consumeMusicChange();
        if (nextFinaleMusic && hasLump(nextFinaleMusic)) {
          S_ChangeMusic(nextFinaleMusic, true);
        }
        if (finale.done) {
          finaleTicAcc = 0;
          demoSeq = -1;
          advanceDemo();
          return;
        }
      } else {
        finaleTicAcc = 0;
      }
    } else if (mode === 'intermission') {
      // Drive the wi_stuff state machine at 35Hz: animated map, the count-up
      // with its sounds, then the "you are here" flash. A press accelerates.
      if (interAdvance) { interAdvance = false; intermission.advance(); }
      while (pause.clock.hasTic()) {
        pause.clock.consumeTic();
        intermission.tick();
      }
      if (intermission.done) {
        if (pendingFinale) {
          const epMatch = /^E(\d)M/i.exec(cur.level.map.name);
          const ep = epMatch ? parseInt(epMatch[1], 10) : 1;
          pendingFinale = false;
          finale.start({ episode: ep, shareware: isShareware });
          mode = 'finale';
          S_Start();
          S_ChangeMusic(finaleMusicFor(hasLump), true);
        } else {
          swap(loadLevel(pendingMap, skill, player));
          mode = 'play';
        }
        return;
      }
    } else {
      while (pause.clock.hasTic()) {
        if (mode === 'title') {
          // A static page (D_PageTicker): just count down, then advance the loop.
          pause.clock.consumeTic();
          if (--pageTic <= 0) { advanceDemo(); return; }
          continue;
        }
        if (mode === 'attract') {
          // The demo drives the ticcmd; it ends only at its recorded end (the
          // DEMOMARKER, i.e. cmds run out) — exactly like vanilla G_CheckDemoStatus.
          // A death near the end is PART of the demo: keep ticking so P_DeathThink
          // plays out (the camera falls to the ground) until the input runs out.
          // (Demos are frame-exact now, so a death is never a desync symptom.)
          if (!demo || demoTic >= demo.cmds.length) { advanceDemo(); return; }
          const c = demo.cmds[demoTic++];
          player.cmd.forwardMove = c.forwardMove;
          player.cmd.sideMove = c.sideMove;
          player.cmd.angleTurn = c.angleTurn;
          player.cmd.buttons = c.buttons;
          if (player.mo) S_UpdateSounds(player.mo);
          P_Ticker([player]);
          if (player.mo) S_UpdateSounds(player.mo);
          statusBar.tick(player);
          pause.clock.consumeTic();
          continue;
        }

        if (devFrozen) { pause.clock.drain(); break; } // dev screenshot: hold the pose
        if (player.mo) S_UpdateSounds(player.mo);
        buildTicCmd();
        P_Ticker([player]);
        if (player.mo) S_UpdateSounds(player.mo);
        statusBar.tick(player);
        // Reveal is a side effect of drawing the 3D view (as in DOOM, where the
        // renderer flags each wall it draws). With the automap up the world isn't
        // rendered, so nothing fills in while you walk it — matching vanilla;
        // instead advance smooth automap zoom/pan at 35Hz (AM_Ticker).
        if (renderer.automap.active) renderer.automap.tick();
        else if (player.mo) AM_Reveal(player.mo);
        pause.clock.consumeTic();

        // Death: USE (space / E / RMB) restarts the level pistol-start. Not fire — so a
        // held trigger from the killing shot can't instantly respawn.
        if (player.state === PST_DEAD && deadAdvance) {
          deadAdvance = false;
          respawn();
          return;
        }

        // A triggered exit goes to the intermission (or the finale after the
        // last level). Break out — `player`/`cur.*` belong to the finished level.
        const exit = cur.level.exitRequested();
        if (exit) {
          // Every level shows its intermission tally first; the episode ender
          // (E1M8, normal exit) then rolls the finale instead of the next level.
          enterIntermission(exit === 'secret');
          pendingFinale = /M8$/.test(cur.level.map.name) && exit === 'normal';
          pause.clock.drain();
          break;
        }
      }
    }
    const switchFlipped = P_ConsumeGeoDirty(); // a used switch renamed a texture
    const wallScrolled = P_ConsumeScrollDirty(); // a special-48 wall scrolled
    if ((mode === 'play' || mode === 'attract') && (syncSectorHeights() || switchFlipped || wallScrolled)) rebuildGeometry();

    const mo = player.mo!;
    S_UpdateSounds(mo); // positional sfx track live player position & facing
    const px = mo.x / FRACUNIT;
    const pz = player.viewZ / FRACUNIT;
    const yaw = (mo.angle / 4294967296) * Math.PI * 2;

    // Same map->world convention as the geometry: world Z is NEGATED map Y, so
    // the forward vector's Z component negates with it. Miss this and the
    // camera faces a mirrored world. Vertical pitch tilts the view up/down when
    // vertical mouselook is active (always 0 during vanilla attract demos).
    const pitch = mode === 'attract' ? 0 : clampPitch(player.pitch);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    let eye = [px, pz, mapYToWorldZ(mo.y / FRACUNIT)];
    let fwd = [Math.cos(yaw) * cp, sp, mapYToWorldZ(Math.sin(yaw)) * cp];
    let target = [eye[0] + fwd[0], eye[1] + fwd[1], eye[2] + fwd[2]];
    // The free camera detaches the view from the player (sim keeps running).
    if (freeCam.active) {
      if (!menu.active && !consoleOpen) freeCam.update(wipeDt / 1000);
      const v = freeCam.view();
      eye = v.eye; target = v.target;
      fwd = norm([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]);
    }

    const layout = computeViewportLayout(renderer.width, renderer.height, statusBarVisible);
    const proj = renderer.clipZeroToOne
      ? perspectiveTan(layout.tanHalfX, layout.tanHalfY, 8, 20000)
      : perspectiveTanGL(layout.tanHalfX, layout.tanHalfY, 8, 20000);
    const mvp = multiply(proj, lookAt(eye, target, [0, 1, 0]));
    // Full-screen colour effects (p_user.c / r_main.c): the invulnerability
    // inverse map and the light-amp full-bright map, each flickering as it runs
    // out; the damage/berserk/pickup/radsuit palette tint; and the weapon muzzle flash.
    const inv = player.powers[0 /* invuln */], inf = player.powers[5 /* infrared */];
    let fixedMap = -1;
    if (inv) fixedMap = (inv > 4 * 32 || (inv & 8)) ? 32 : -1;
    else if (inf) fixedMap = (inf > 4 * 32 || (inf & 8)) ? 1 : -1;
    const pal = (mode === 'play' || mode === 'attract') ? computePaletteRow(player) : 0;

    // Mirror live sector light and the animation redirect into game-owned scratch;
    // the renderer uploads them. The sim mutates sector.lightLevel in place.
    const sim = cur.level.sim;
    if (sectorLight.length !== sim.sectors.length) sectorLight = new Float32Array(sim.sectors.length);
    for (let i = 0; i < sim.sectors.length; i++) sectorLight[i] = sim.sectors[i].lightLevel;
    if (texTrans.length !== cur.geo.textures.length) {
      texTrans = new Uint32Array(cur.geo.textures.length);
      for (let i = 0; i < texTrans.length; i++) texTrans[i] = i;
    }
    if (cur.geo.anims.length) updateAnimTranslation(cur.geo.anims, P_LevelTime(), texTrans);

    const right = norm(cross(fwd, [0, 1, 0]));
    const up = cross(right, fwd);
    if (!import.meta.LITE) {
      const frustum = buildCameraFrustum(eye, fwd, right, up, layout.tanHalfX, layout.tanHalfY);
      // Feed the camera + viewport Y slice to the post-process pass so effects
      // reconstruct exact world positions from depth (iWorldPos), and tell it
      // whether any liquid surface intersects the view frustum.
      renderer.postProcess?.setCamera(
        eye, right, up, fwd, layout.tanHalfX, layout.tanHalfY, layout.viewOffsetY, layout.viewScaleY,
      );
      const viewerSector = freeCam.active ? -1 : (mo.sector?.index ?? -1);
      const liquidVisible = (mode === 'play' || mode === 'attract')
        && !renderer.automap.active
        && isAnyLiquidVisible(frustum, cur.geo.liquidBounds, sim.source.reject, sim.sectors.length, viewerSector);
      renderer.postProcess?.setLiquidVisible?.(liquidVisible);
      // Realtime PBR Render Packs: gather frustum- and REJECT-culled dynamic point lights (muzzle
      // flashes, projectiles, glowing props, sector light, and holiday wall strands).
      if (renderer.pbr?.enabled && renderer.setPbrLighting && (mode === 'play' || mode === 'attract')) {
        const christmasPbr = renderPacks && isChristmasRenderPack(renderPacks.activePack)
          ? {
              strandLights: (renderPacks.activePack.holiday?.wallLights ?? true)
                ? cur.geo.christmas.wallLights.strandLights
                : undefined,
              holidayMonsters: true,
            }
          : undefined;
        const lightCount = collectPbrLights(
          sim,
          player,
          cur.geo.staticLights,
          eye,
          norm(fwd),
          now * 0.001,
          pbrLightPosRad,
          pbrLightColInt,
          frustum,
          viewerSector,
          christmasPbr,
        );
        renderer.setPbrLighting(
          eye,
          pbrLightPosRad,
          pbrLightColInt,
          lightCount,
          now * 0.001,
          yaw,
          (mo.sector?.lightLevel ?? 200) / 255,
          player.extraLight,
        );
      }
    }
    const { opaqueCount, fuzzCount } = buildSprites(mo.x, mo.y);

    // Automap: build its lines from the live level. The mobj walk is lazy — only
    // used with iddt; skip S_NULL/MF_NOSECTOR markers (e.g. MT_TELEPORTMAN).
    if (renderer.automap.active) {
      renderer.automap.prepare(sim.lines, mo, (function* () {
        for (const sec of sim.sectors) {
          let m = sec.thingList;
          while (m) {
            if (isRenderableMobj(m)) yield m;
            m = m.snext;
          }
        }
      })(), layout.vpAspect, player.powers[4 /* pw_allmap */] > 0, statusBarVisible,
        sim.source.blockMap.originX, sim.source.blockMap.originY);
    }

    // A melt on every screen change: entering/leaving a level (including same-map
    // restarts via levelGen), the intermission, finale stages, saves, or attract pages.
    const screenKey = `${mode}:${levelGen}:${cur.level.map.name}:${pageName}:${finale.stage}:${loadSerial}`;
    if (screenKey !== lastScreenKey) {
      if (lastScreenKey !== '' && !devFrozen) renderer.requestWipe(); // no melt on dev warps
      lastScreenKey = screenKey;
      hudMsgTimer = 0; // a stale pickup message shouldn't carry across screens
      if (mode === 'play') lastHudMsg = '';
    }

    renderer.beginFrame(devMagenta);
    renderer.setViewport(
      layout.vpX, layout.vpY, layout.vpW, layout.vpH,
      layout.hudScaleX, layout.hudScaleY, P_LevelTime(),
    );
    renderer.hudBeginFrame();

    // The world renders while playing AND during the attract demo. Intermission
    // and the finale are separate screens.
    if (mode === 'play' || mode === 'attract') {
      const viewRect = computeViewRect(screenSize);
      if (renderer.automap.active) {
        renderer.drawAutomap(); // the overhead map replaces the 3D view
      } else {
        if (viewRect.bordered) {
          renderer.drawHud(buildViewBorder(viewRect, renderer.patchOf, isDoom2), pal);
          renderer.setViewRect(viewRect.x, viewRect.y, viewRect.w, viewRect.h);
        }
        const drawAspect = viewRect.bordered
          ? (renderer.width * layout.hudScaleX * (viewRect.w / 320)) /
            Math.max(1, renderer.height * layout.hudScaleY * (viewRect.h / 200))
          : layout.vpAspect;
        const drawTanHalfX = layout.tanHalfX;
        const drawTanHalfY = viewRect.bordered ? drawTanHalfX / (drawAspect * 1.2) : layout.tanHalfY;
        const drawMvp = viewRect.bordered
          ? multiply(
              renderer.clipZeroToOne
                ? perspectiveTan(drawTanHalfX, drawTanHalfY, 8, 20000)
                : perspectiveTanGL(drawTanHalfX, drawTanHalfY, 8, 20000),
              lookAt(eye, target, [0, 1, 0]),
            )
          : mvp;

        renderer.drawWorld(drawMvp, pal, fixedMap, player.extraLight, sectorLight, texTrans);
        if (!devMagenta) {
          renderer.drawSky(drawMvp, right, up, fwd, drawTanHalfX, drawTanHalfY, cur.geo.skyLayer, pal);
        }
        // Christmas Render Packs: 3D hanging wall light strands + outdoor F_SKY1 snowfall.
        // The opaque garlands go before sprites so Spectres refract (and occlude) them;
        // translucent halos and snow go after.
        const holiday = !import.meta.LITE && renderPacks && isChristmasRenderPack(renderPacks.activePack) && renderer.drawChristmasEffects
          ? {
              wallLights: renderPacks.activePack.holiday?.wallLights ?? true,
              outdoorSnow: renderPacks.activePack.holiday?.outdoorSnow ?? true,
              retroStyle: renderPacks.activePack.holiday?.retroStyle ?? false,
            }
          : null;
        if (holiday) renderer.drawChristmasEffects!(drawMvp, right, up, now * 0.001, { ...holiday, phase: 'opaque' });
        if (opaqueCount + fuzzCount > 0) renderer.drawSprites(instances, opaqueCount, fuzzCount, right, P_LevelTime());
        if (holiday) renderer.drawChristmasEffects!(drawMvp, right, up, now * 0.001, { ...holiday, phase: 'translucent' });

        // The player's weapon: both overlays (gun, then flash) at their psprite
        // position with vanilla's -16 status-bar offset, STBAR clipping,
        // sector/fixedMap COLORMAP shading, and Partial Invisibility fuzz.
        const overlay: Quad[] = [];
        for (const which of [ps_weapon, ps_flash]) {
          const psp = player.psprites[which];
          const lump = pspriteLump(psp.state);
          if (lump) {
            const pr = computePspriteRenderParams(player, psp, statusBarVisible, fixedMap);
            overlay.push({
              name: lump,
              x: pr.x,
              y: pr.y,
              sid: SID_WEAPON,
              cmapRow: pr.cmapRow,
              fuzz: pr.fuzz,
              clipBottom: pr.clipBottom,
            });
          }
        }
        renderer.drawHud(overlay, pal);

        // Visual crosshair centered on the live 3D view (the bordered view rect, or
        // rows 0..168 / 0..200 of the 4:3 HUD space), aspect-corrected to stay square.
        if (!import.meta.LITE && shouldDrawCrosshair({
          enabled: crosshairEnabled,
          mode,
          menuActive: menu.active,
          automapActive: renderer.automap.active,
          consoleOpen,
          freeCamActive: freeCam.active,
          playerDead: player.state === PST_DEAD,
        })) {
          renderer.drawHud([buildCrosshairQuad(
            CRT_DISPLAY_ASPECT, viewRect.x + viewRect.w / 2, viewRect.y + viewRect.h / 2,
          )], 0);
        }
        if (viewRect.bordered) renderer.resetViewRect();
      }

      // Status bar over the world (and under the automap), with the palette tint.
      if (statusBarVisible) renderer.drawHud(statusBar.build(player, layout.hudScaleX), pal);

      // Automap HUD overlays: numbered marks (AMMNUM0..9) + level title above STBAR.
      if (renderer.automap.active) {
        const amQuads = renderer.automap.hudQuads(renderer.patchOf, cur.level.map.name, statusBarVisible);
        if (amQuads.length) renderer.drawHud(amQuads, 0);
      }

      // Dev overlay: live player X/Y/angle so you can read off a spot to warp to.
      if (devPlayerPos && player.mo) {
        const m = player.mo;
        const a = Math.round((m.angle >>> 0) / 4294967296 * 360) % 360;
        renderer.drawHud(drawText(renderer.patchOf, `X ${m.x >> 16} Y ${m.y >> 16} A ${a}`, 4, 4), pal);
      }

      // Keyboard Pause banner (d_main.c: M_PAUSE centered at top of view window).
      if (pause.showPauseBanner(mode, menu.active)) {
        const pauseW = renderer.patchOf.get('M_PAUSE')?.width ?? 68;
        const px = viewRect.bordered ? viewRect.x + ((viewRect.w - pauseW) >> 1) : ((320 - pauseW) >> 1);
        const py = renderer.automap.active ? 4 : (viewRect.bordered ? viewRect.y + 4 : 4);
        renderer.drawHud([{ name: 'M_PAUSE', x: px, y: py }], 0);
      }
    }

    // Intermission: the animated map with the tally / next-level screens.
    if (mode === 'intermission') renderer.drawHud(intermission.draw(renderer.patchOf), 0);

    // Title / credits / help2: a single full-screen page over black.
    if (mode === 'title') renderer.drawHud([{ name: pageName, x: 0, y: 0 }], 0);

    // Finale: authentic FLOOR4_8 flat + 3-tic/char typewriter crawl -> HELP2/CREDIT splash.
    if (mode === 'finale') renderer.drawHud(finale.draw(renderer.patchOf), 0);

    // Pickup / system notification along the top edge (F5/F8/F11 work on title & menu too).
    if (hudMsgTimer > 0) renderer.drawHud(drawText(renderer.patchOf, hudMsg, 0, 0), pal);

    // Menu over everything (inherits active gameplay palette tint, matching vanilla; skull blinked at 35Hz above).
    renderer.drawHud(menu.build(renderer.patchOf), pal);

    // Console on top of the menu.
    if (consoleOpen) {
      const con: Quad[] = [];
      consoleLog.forEach((line, i) => con.push(...drawText(renderer.patchOf, line, 4, 4 + i * 10)));
      con.push(...drawText(renderer.patchOf, `>${consoleText}_`, 4, 4 + consoleLog.length * 10));
      renderer.drawHud(con, 0);
    }

    renderer.present(wipeDt);

    // Sync touch HUD mode & button indicators (skipped entirely on desktop).
    if (!import.meta.LITE && touchControls && touchInput && touchDetector?.isActive()) {
      let touchScreen: TouchScreenMode;
      if (menu.isTyping()) touchScreen = 'save-typing';
      else if (menu.hasMessage()) touchScreen = menu.modalNeedsInput ? 'modal-yn' : 'modal-ok';
      else if (menu.isReadPage) touchScreen = 'read';
      else if (menu.active) touchScreen = 'menu';
      else if (mode === 'title' || mode === 'attract') touchScreen = 'title';
      else if (mode === 'intermission' || mode === 'finale') touchScreen = 'advance';
      else if (mode === 'play' && player.state === PST_DEAD) touchScreen = 'dead';
      else if (mode === 'play' && renderer.automap.active) touchScreen = 'automap';
      else touchScreen = 'play';

      const activeWp = player.pendingWeapon !== WP_NOCHANGE ? player.pendingWeapon : player.readyWeapon;
      touchControls.sync({
        screen: touchScreen,
        running: touchInput.isRunning(input.alwaysRun),
        automapActive: renderer.automap.active,
        automapFollow: renderer.automap.followMode,
        automapGrid: renderer.automap.grid,
        automapBig: renderer.automap.bigState,
        statusBarVisible,
        activeWeapon: activeWp,
        weaponSlots: getWeaponSlotStates(player, weaponAvailable, isShareware, isDoom2),
        mapName: cur.level.map.name,
        saveSlot: menu.activeSaveSlot,
        saveString: menu.activeSaveString,
        saveSlotOccupied: menu.activeSaveSlotOccupied,
        settingsOpen: (mobileConfigUi?.isMobileMode() ? mobileConfigUi.isOpen() : controlsUi?.isOpen()) ?? false,
      });
    }
  };

  advanceDemo(); // start on the title screen, then cycle demos (DOOM's attract loop)
  requestAnimationFrame(frame);

  // Always exposed (not ?dev-gated), since pausing is a normal user action.
  (globalThis as Record<string, unknown>).__game = {
    togglePause(): boolean { return pause.toggleToolbarPause(performance.now()); },
    setPaused(v: boolean): void { pause.setToolbarPause(v, performance.now()); },
    isPaused(): boolean { return pause.isPaused(mode, menu.active); },
    getWadInfo(): WadInfo { return wadInfo; },
  };

  // WAD loader, Render Pack selector and mobile settings sheet. Always exposed (not
  // ?dev-gated): loading DOOM.WAD or switching Render Packs is a normal user action.
  if (!import.meta.LITE && renderPacks) {
    renderPacks.onChange(() => {
      syncHolidayVisuals();
      mobileConfigUi?.syncStatus();
    });
    wireRenderPackSelector(canvas, renderPacks, (msg) => {
      if (messagesEnabled && mode === 'play') { hudMsg = msg; hudMsgTimer = HUD_MSG_MS; }
    }, { onUserSelect: () => persistRenderPackSelection() });
    syncHolidayVisuals();

    // Every caller reloads because the stored WAD just changed, so drop the
    // `?wad=shareware` recovery bypass; otherwise startup would ignore the change.
    const reloadPage = opts.reloadPage ?? (() => {
      const next = urlWithoutSharewareBypass(location.href);
      if (next) location.replace(next);
      else location.reload();
    });
    const wadStore = opts.wadStore ?? createIndexedDbWadStore();
    const applyWadBuffer = async (buffer: ArrayBuffer, fileName: string, autoReload = true): Promise<WadApplyResult> => {
      const res = await storeUserWadBuffer(buffer, fileName, { store: wadStore });
      if (res.ok && autoReload) reloadPage();
      return res;
    };
    wireWadUI(canvas, {
      getInfo: () => wadInfo,
      loadFile: async (file: File) => applyWadBuffer(await file.arrayBuffer(), file.name, true),
      clearPwads: async () => {
        await clearStoredPwads(wadStore);
        reloadPage();
      },
      resetToShareware: async () => {
        await resetToSharewareWad(wadStore);
        reloadPage();
      },
    });

    mobileConfigUi = wireMobileConfigUI(canvas, {
      isTouchActive: () => touchDetector?.isActive() ?? false,
      onTouchActiveChange: (cb) => touchDetector?.onChange(cb) ?? (() => {}),
      getStatus: () => {
        let activeFilterCount = 0;
        if (renderer.postProcess) {
          const cfg = renderer.postProcess.getFilterConfig();
          const waterPbr = renderer.postProcess.isWaterPbrEnabled();
          activeFilterCount = countActiveFilters(cfg)
            + (waterPbr && cfg.objects.liquids === NONE_EFFECT ? 1 : 0);
        }
        return {
          controlsCustomized,
          activeFilterCount,
          nonDefaultPack: renderPacks.activeId !== RETRO_PACK_ID,
          packStatus: renderPacks.status,
          packStatusText: renderPacks.status === 'loading'
            ? 'Loading pack...'
            : renderPacks.status === 'error'
              ? 'Pack unavailable'
              : undefined,
        };
      },
      syncControls: () => controlsUi?.sync(),
      onOpenChange: (open) => {
        const fx = pause.setWebConfigOpen(open, performance.now());
        if (fx.shouldClearInput) clearInput();
        if (fx.shouldExitPointerLock) releasePointerLock();
      },
      onModeChange: () => {
        requestAnimationFrame(() => renderer.resize());
      },
    });

    Object.assign((globalThis as Record<string, unknown>).__game as object, {
      loadWadBuffer(buffer: ArrayBuffer, fileName: string, autoReload = true): Promise<WadApplyResult> {
        return applyWadBuffer(buffer, fileName, autoReload);
      },
      async resetWad(autoReload = true): Promise<boolean> {
        const ok = await resetToSharewareWad(wadStore);
        if (ok && autoReload) reloadPage();
        return ok;
      },
      getRenderPack(): string { return renderPacks.activeId; },
      setRenderPack(id: string): Promise<boolean> { return renderPacks.select(id); },
      listRenderPacks(): Array<{ id: string; label: string; description: string }> {
        return renderPacks.list().map(({ id, label, description }) => ({ id, label, description }));
      },
      renderPackStatus(): string { return renderPacks.status; },
      isChristmasPackActive(): boolean { return isChristmasRenderPack(renderPacks.activePack); },
      getHolidayGreeting(): string | null { return customHolidayGreeting; },
      setHolidayGreeting(raw: string | null): string | null {
        customHolidayGreeting = raw ? sanitizeHolidayGreeting(raw) : null;
        syncHolidayVisuals();
        return customHolidayGreeting;
      },
      isHolidayBannerActive(): boolean { return holidayBannerActive; },
      isPbrEnabled(): boolean { return Boolean(renderer.pbr?.enabled); },
      isWaterPbrEnabled(): boolean {
        return renderer.postProcess
          ? renderer.postProcess.isWaterPbrEnabled()
          : (renderPacks.activePack.materials?.liquidPbr ?? false);
      },
      registerRenderPack(pack: RenderPack): void { renderPackRegistry.register(pack); },
    });
  }

  if (devParams.has('dev')) {
    // Headless test hook: load a map and place the player at an exact pose, or
    // deterministically step demos and scripted scenarios tic-by-tic for visual
    // regression testing. Guarded by ?dev — absent in normal play.
    const syncScreenKeyNoWipe = (): void => {
      lastScreenKey = `${mode}:${levelGen}:${cur.level.map.name}:${pageName}:${finale.stage}:${loadSerial}`;
    };
    const tickHudMessage = (): void => {
      const p = cur.level.player;
      if (hudMsgTimer > 0) hudMsgTimer = Math.max(0, hudMsgTimer - MS_PER_TIC);
      if (p.message) {
        showHudMessage(p.message, false);
        p.message = '';
      }
    };
    const syncDirtyGeo = (): void => {
      const switchFlipped = P_ConsumeGeoDirty();
      const wallScrolled = P_ConsumeScrollDirty();
      if (syncSectorHeights() || switchFlipped || wallScrolled) rebuildGeometry();
    };
    const dispatchVanillaKey = (keycode: number): void => {
      if (keycode === 9 /* KEY_TAB */) {
        renderer.automap.toggle();
        return;
      }
      const mapCode: Record<number, string> = {
        61: 'Equal',
        45: 'Minus',
        48: 'Digit0',
        102: 'KeyF',
        103: 'KeyG',
        109: 'KeyM',
        99: 'KeyC',
      };
      const code = mapCode[keycode];
      if (code && renderer.automap.active) {
        renderer.automap.key(code, true, false);
        const msg = renderer.automap.consumeMessage();
        if (msg) cur.level.player.message = msg;
        renderer.automap.key(code, false);
      }
    };

    (globalThis as Record<string, unknown>).__dev = {
      warp(map: string, x: number, y: number, angleDeg: number, pitchDeg = 0): void {
        swap(loadLevel(map, skill));
        mode = 'play';
        devFrozen = true;
        const p = cur.level.player, mo = p.mo;
        if (!mo) return;
        mo.x = Math.round(x * FRACUNIT);
        mo.y = Math.round(y * FRACUNIT);
        mo.angle = (Math.round((angleDeg / 360) * 4294967296) >>> 0);
        p.pitch = clampPitch((pitchDeg * Math.PI) / 180);
        mo.momx = mo.momy = mo.momz = 0;
        const sec = cur.level.sectorAt(mo.x, mo.y);
        mo.z = mo.floorZ = sec.floorHeight;
        p.viewZ = (mo.z + p.viewHeight) | 0;
      },
      showTitlePage(name = 'TITLEPIC'): void {
        menu.close();
        pause.setUserPaused(false, performance.now());
        pause.setToolbarPause(true, performance.now());
        clearInput();
        demo = null;
        devFrozen = true;
        showPage(name, 170);
        hudMsg = '';
        lastHudMsg = '';
        hudMsgTimer = 0;
        syncScreenKeyNoWipe();
      },
      loadDemo(
        nameOrBytes: string | number[],
        opts: { screenSize?: number; showMessages?: boolean } = {},
      ): { map: string; skill: number; totalTics: number } {
        menu.close();
        pause.setUserPaused(false, performance.now());
        pause.setToolbarPause(true, performance.now());
        clearInput();
        M_ResetCheatBuffer();
        screenSize = opts.screenSize ?? 7;
        statusBarVisible = screenSize < 8;
        messagesEnabled = opts.showMessages ?? true;
        crosshairEnabled = false;
        demo = typeof nameOrBytes === 'string'
          ? readDemo(wad, nameOrBytes)
          : parseDemoBytes('CUSTOM', new Uint8Array(nameOrBytes));
        demoTic = 0;
        swap(loadLevel(`E${demo.episode}M${demo.map}`, demo.skill, undefined, {
          fastMonsters: demo.fastParm,
          respawnMonsters: demo.respawnParm,
          noMonsters: demo.noMonsters,
        }));
        cur.level.player.autoAim = true;
        cur.level.player.pitch = 0;
        mode = 'attract';
        devFrozen = true;
        hudMsg = '';
        lastHudMsg = '';
        hudMsgTimer = 0;
        syncScreenKeyNoWipe();
        return { map: cur.level.map.name, skill: demo.skill, totalTics: demo.cmds.length };
      },
      stepDemoTics(count: number): { levelTime: number; demoTic: number; done: boolean } {
        const player = cur.level.player;
        for (let i = 0; i < count; i++) {
          if (!demo || demoTic >= demo.cmds.length) break;
          const c = demo.cmds[demoTic++];
          player.cmd.forwardMove = c.forwardMove;
          player.cmd.sideMove = c.sideMove;
          player.cmd.angleTurn = c.angleTurn;
          player.cmd.buttons = c.buttons;
          P_Ticker([player]);
          statusBar.tick(player);
          tickHudMessage();
        }
        syncDirtyGeo();
        return {
          levelTime: P_LevelTime(),
          demoTic,
          done: !demo || demoTic >= demo.cmds.length,
        };
      },
      startScenario(opts: {
        map: string;
        skill?: number;
        fastMonsters?: boolean;
        respawnMonsters?: boolean;
        noMonsters?: boolean;
        screenSize?: number;
        showMessages?: boolean;
        autoAim?: boolean;
      }): { map: string; skill: number } {
        menu.close();
        pause.setUserPaused(false, performance.now());
        pause.setToolbarPause(true, performance.now());
        clearInput();
        M_ResetCheatBuffer();
        skill = opts.skill ?? 2;
        screenSize = opts.screenSize ?? 7;
        statusBarVisible = screenSize < 8;
        messagesEnabled = opts.showMessages ?? true;
        crosshairEnabled = false;
        demo = null;
        demoTic = 0;
        swap(loadLevel(opts.map, skill, undefined, {
          fastMonsters: opts.fastMonsters,
          respawnMonsters: opts.respawnMonsters,
          noMonsters: opts.noMonsters,
        }));
        cur.level.player.autoAim = opts.autoAim ?? true;
        cur.level.player.pitch = 0;
        mode = 'play';
        devFrozen = true;
        hudMsg = '';
        lastHudMsg = '';
        hudMsgTimer = 0;
        syncScreenKeyNoWipe();
        return { map: cur.level.map.name, skill };
      },
      stepScenarioTic(
        cmd: { forwardMove?: number; sideMove?: number; angleTurn?: number; buttons?: number } = {},
        events: Array<{ kind: 'cheat'; text: string } | { kind: 'key'; keycode: number }> = [],
      ): { levelTime: number } {
        const player = cur.level.player;
        for (const ev of events) {
          if (ev.kind === 'cheat') {
            for (const ch of ev.text.toLowerCase()) {
              M_CheatKey(ch, player, cheatEnv);
            }
          } else if (ev.kind === 'key') {
            dispatchVanillaKey(ev.keycode);
          }
        }
        player.cmd.forwardMove = cmd.forwardMove ?? 0;
        player.cmd.sideMove = cmd.sideMove ?? 0;
        player.cmd.angleTurn = cmd.angleTurn ?? 0;
        player.cmd.buttons = cmd.buttons ?? 0;
        P_Ticker([player]);
        statusBar.tick(player);
        if (renderer.automap.active) renderer.automap.tick();
        else if (player.mo) AM_Reveal(player.mo);
        tickHudMessage();
        syncDirtyGeo();
        return { levelTime: P_LevelTime() };
      },
      renderFrame(): Promise<void> {
        frameBody(performance.now());
        return new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        });
      },
      nudgeAngle(angleDeg: number): void {
        const mo = cur.level.player.mo;
        if (!mo) return;
        const deltaBam = Math.round((angleDeg / 360) * 4294967296);
        mo.angle = (mo.angle + deltaBam) >>> 0;
      },
      telemetry() {
        const p = cur.level.player;
        const mo = p.mo;
        const { prndIndex } = randomIndices();
        return {
          kind: mode === 'title' ? 'title' : 'level',
          map: cur.level.map.name,
          levelTime: P_LevelTime(),
          x: mo?.x ?? 0,
          y: mo?.y ?? 0,
          z: mo?.z ?? 0,
          viewZ: p.viewZ,
          angle: mo ? (mo.angle >>> 0) : 0,
          health: p.health,
          armorPoints: p.armorPoints,
          readyWeapon: p.readyWeapon,
          weaponOwned: [...p.weaponOwned],
          ammo: [...p.ammo],
          palette: (mode === 'play' || mode === 'attract') ? computePaletteRow(p) : 0,
          extraLight: p.extraLight,
          automapActive: renderer.automap.active,
          prndIndex,
        };
      },
      state() {
        const p = cur.level.player;
        const mo = p.mo;
        return {
          mode,
          map: cur.level.map.name,
          skill,
          levelTime: P_LevelTime(),
          x: mo?.x ?? 0,
          y: mo?.y ?? 0,
          z: mo?.z ?? 0,
          angle: mo ? (mo.angle >>> 0) : 0,
          pitch: p.pitch,
          health: p.health,
          playerState: p.state,
          armorPoints: p.armorPoints,
          armorType: p.armorType,
          ammo: [...p.ammo],
          weaponOwned: [...p.weaponOwned],
          readyWeapon: p.readyWeapon,
          cards: [...p.cards],
          killCount: p.killCount,
          itemCount: p.itemCount,
          secretCount: p.secretCount,
          hudMsg: hudMsgTimer > 0 ? hudMsg : '',
          menuActive: menu.active,
          menuId: menu.currentMenuId,
          menuTyping: menu.isTyping(),
          menuMessage: menu.currentMessage(),
          menuSlots: [...menu.slotLabels()],
          // Live preference-driven engine state (headless persistence checks).
          controls: currentControlsPrefs(),
          touch: {
            active: touchDetector?.isActive() ?? false,
            mode: touchDetector?.getMode(),
            source: touchDetector?.getSource(),
            prefs: { ...touchPrefs },
            urlOverride: touchUrlOverride,
            running: touchInput?.isRunning(input.alwaysRun),
          },
          options: menu.getOptions(),
          automap: { active: renderer.automap.active, followMode: renderer.automap.followMode, grid: renderer.automap.grid },
          renderPack: renderPacks?.activeId ?? 'retro',
          renderPackStatus: renderPacks?.status,
          wad: wadInfo,
          webConfig: {
            mobileMode: mobileConfigUi?.isMobileMode() ?? false,
            open: mobileConfigUi?.isOpen() ?? false,
            activeTab: mobileConfigUi?.getActiveTab() ?? 'controls',
            paused: pause.isPaused(mode, menu.active),
            webConfigPaused: pause.isWebConfigOpen(),
          },
          crosshairDrawn: !import.meta.LITE && shouldDrawCrosshair({
            enabled: crosshairEnabled,
            mode,
            menuActive: menu.active,
            automapActive: renderer.automap.active,
            consoleOpen,
            freeCamActive: freeCam.active,
            playerDead: p.state === PST_DEAD,
          }),
        };
      },
    };
  }
}
