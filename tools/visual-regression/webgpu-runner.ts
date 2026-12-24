// Browser runner for WebGPU-DOOM visual regression tests.
//
// Starts a strictly localhost-bound (127.0.0.1) ephemeral-port static server
// and launches Playwright's OWN isolated headless Chromium instance (never
// touching any existing Chrome CDP session on 127.0.0.1:9222).

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { FrameTelemetry } from './compare.js';
import { decodePng, type RgbaImage } from './png.js';
import {
  compileVanillaLmp,
  getScenarioCaptureTics,
  type ScriptEvent,
  type VisualScenario,
} from './scenario-dsl.js';

export type WebBackend = 'webgpu' | 'webgl2';

export interface WebCapturedFrame {
  tic: number;
  pngPath: string;
  image: RgbaImage;
  telemetry: FrameTelemetry;
}

export interface WebCaptureResult {
  backend: WebBackend;
  frames: WebCapturedFrame[];
  durationMs: number;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wad': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
};

const SAFE_SCENARIO_ID = /^[a-z0-9_-]+$/i;

/**
 * Resolve a local Chromium/Chrome executable without ever connecting to an
 * already-running user Chrome CDP port.
 */
export function resolveChromiumExecutable(): string | undefined {
  const envPath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || process.env.CHROME_PATH?.trim();
  if (envPath && existsSync(envPath)) return envPath;

  // 1. Playwright's own expected binary path (if installed for this playwright-core version)
  try {
    const pwPath = chromium.executablePath();
    if (pwPath && existsSync(pwPath)) return pwPath;
  } catch {
    // fall through to cache/system discovery
  }

  // 2. Any cached Playwright Chromium revision on macOS or Linux
  const cacheRoots = [
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
  ];
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSync(root)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidates = [
        join(root, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        join(root, d, 'chrome-linux', 'chrome'),
      ];
      for (const c of candidates) {
        if (existsSync(c)) return c;
      }
    }
  }

  // 3. System Chrome / Chromium
  const systemCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  for (const c of systemCandidates) {
    if (existsSync(c)) return c;
  }

  return undefined;
}

/**
 * Start a strictly 127.0.0.1 ephemeral-port read-only static HTTP server
 * serving `repoRoot` with path-traversal protection and hardened headers.
 */
async function startLocalStaticServer(repoRoot: string): Promise<{ server: Server; baseUrl: string }> {
  const canonicalRoot = resolve(repoRoot);
  const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : canonicalRoot + sep;

  const server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const rawUrl = req.url ?? '/';
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(rawUrl, 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = resolve(canonicalRoot, relPath);
    if (resolved !== canonicalRoot && !resolved.startsWith(rootPrefix)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const body = readFileSync(resolved);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral 127.0.0.1 HTTP server');
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

export class WebGpuDoomSession {
  private readonly server: Server;
  private readonly browser: Browser;
  private readonly page: Page;
  readonly backend: WebBackend;
  readonly baseUrl: string;

  private constructor(
    server: Server,
    browser: Browser,
    page: Page,
    backend: WebBackend,
    baseUrl: string,
  ) {
    this.server = server;
    this.browser = browser;
    this.page = page;
    this.backend = backend;
    this.baseUrl = baseUrl;
  }

  static async create(params: {
    repoRoot: string;
    backend?: WebBackend;
    width?: number;
    height?: number;
  }): Promise<WebGpuDoomSession> {
    const { repoRoot, backend = 'webgpu', width = 640, height = 480 } = params;
    const executablePath = resolveChromiumExecutable();
    if (!executablePath) {
      throw new Error(
        'No Chromium/Chrome executable found. Run `npx playwright-core install chromium` or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.',
      );
    }

    const { server, baseUrl } = await startLocalStaticServer(repoRoot);
    const launchArgs = [
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--mute-audio',
    ];
    if (process.platform === 'darwin') {
      launchArgs.push('--use-angle=metal');
    }

    let browser: Browser;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: launchArgs,
      });
    } catch (err) {
      server.close();
      throw err;
    }

    try {
      const context = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();

      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const rendererParam = backend === 'webgl2' ? 'webgl' : 'webgpu';
      const url = `${baseUrl}/index.html?renderer=${rendererParam}&dev&nostats&pack=retro`;
      await page.goto(url, { waitUntil: 'domcontentloaded' });

      // Hide web chrome so #screen fills the exact 4:3 viewport cleanly (640x480).
      await page.addStyleTag({
        content: `
          #toolbar, .ctrl-floating, .ctrl-panel, .fx-panel, .wad-floating, #wad-panel, #config-trigger-wrap, #mobile-config-backdrop, #touch-hud { display: none !important; }
          html, body, #stage, #screen { width: 100vw !important; height: 100vh !important; margin: 0 !important; padding: 0 !important; }
        `,
      });

      await page.waitForFunction(
        () => Boolean(
          (window as unknown as { __dev?: { renderFrame?: unknown } }).__dev?.renderFrame
          || document.querySelector('#renderer-unavailable')
          || document.querySelector('#boot-error'),
        ),
        undefined,
        { timeout: 25_000 },
      );

      // Ensure the requested GPU backend actually booted (no unavailability overlay or silent fallback).
      const bootFailure = await page.evaluate(() => {
        const el = document.querySelector('#renderer-unavailable') ?? document.querySelector('#boot-error');
        return el ? (el.textContent?.trim() || 'renderer unavailable') : null;
      });
      if (bootFailure) {
        throw new Error(
          backend === 'webgpu'
            ? `WebGPU was unavailable in headless Chromium (${bootFailure}). Pass --backend webgl2 or ensure GPU WebGPU is available.`
            : `WebGL2 backend failed to initialize in headless Chromium (${bootFailure}).`,
        );
      }
      const activeBackend = await page.evaluate(() => {
        const g = (window as unknown as { __game?: { getRendererBackend?: () => string } }).__game;
        return g?.getRendererBackend?.() ?? null;
      });
      if (backend === 'webgpu' && activeBackend === 'webgl') {
        throw new Error(
          'WebGPU was unavailable in headless Chromium and fell back to WebGL2. Pass --backend webgl2 or ensure GPU WebGPU is available.',
        );
      }
      if (backend === 'webgl2' && activeBackend === 'webgpu') {
        throw new Error('Requested --backend webgl2, but WebGPU backend booted instead.');
      }
      if (pageErrors.length > 0) {
        throw new Error(`Page error during startup: ${pageErrors.join('; ')}`);
      }

      // Ensure Retro pack is active and canvas resize settled.
      await page.evaluate(async () => {
        window.dispatchEvent(new Event('resize'));
        const g = (window as unknown as { __game?: { setRenderPack?: (id: string) => Promise<boolean> } }).__game;
        if (g?.setRenderPack) await g.setRenderPack('retro');
      });

      return new WebGpuDoomSession(server, browser, page, backend, baseUrl);
    } catch (err) {
      await browser.close();
      server.close();
      throw err;
    }
  }

  async runScenario(params: {
    scenario: VisualScenario;
    workDir: string;
    injectAngleOffsetDeg?: number;
  }): Promise<WebCaptureResult> {
    const { scenario, workDir, injectAngleOffsetDeg = 0 } = params;
    if (!SAFE_SCENARIO_ID.test(scenario.id)) {
      throw new Error(`Unsafe scenario id: ${scenario.id}`);
    }

    const outDir = join(workDir, scenario.id);
    mkdirSync(outDir, { recursive: true });
    const t0 = performance.now();

    // Vanilla screenblocks 10 -> WebGPU-DOOM screenSize 7 (320x168 + STBAR).
    const screenSize = Math.max(0, Math.min(8, (scenario.screenblocks ?? 10) - 3));
    const showMessages = scenario.showMessages ?? true;
    const captureTics = getScenarioCaptureTics(scenario);
    const canvasLocator = this.page.locator('#screen');
    const frames: WebCapturedFrame[] = [];

    const captureCurrent = async (tic: number, filename: string): Promise<void> => {
      if (injectAngleOffsetDeg !== 0 && scenario.kind !== 'title') {
        await this.page.evaluate((deg: number) => {
          const dev = (window as unknown as { __dev: { nudgeAngle?: (d: number) => void } }).__dev;
          dev.nudgeAngle?.(deg);
        }, injectAngleOffsetDeg);
      }

      const telemetry = await this.page.evaluate(async () => {
        const dev = (window as unknown as {
          __dev: { renderFrame: () => Promise<void>; telemetry: () => FrameTelemetry };
        }).__dev;
        await dev.renderFrame();
        return dev.telemetry();
      });

      const pngBuf = await canvasLocator.screenshot({ type: 'png' });
      const pngPath = join(outDir, filename);
      writeFileSync(pngPath, pngBuf);

      if (injectAngleOffsetDeg !== 0 && scenario.kind !== 'title') {
        // Restore angle so subsequent tics don't accumulate extra test perturbation
        await this.page.evaluate((deg: number) => {
          const dev = (window as unknown as { __dev: { nudgeAngle?: (d: number) => void } }).__dev;
          dev.nudgeAngle?.(-deg);
        }, injectAngleOffsetDeg);
      }

      frames.push({
        tic,
        pngPath,
        image: decodePng(new Uint8Array(pngBuf)),
        telemetry,
      });
    };

    if (scenario.kind === 'title') {
      await this.page.evaluate((pageName: string) => {
        const dev = (window as unknown as { __dev: { showTitlePage: (n: string) => void } }).__dev;
        dev.showTitlePage(pageName);
      }, scenario.pageName ?? 'TITLEPIC');
      await captureCurrent(0, 'title.png');
    } else if (scenario.kind === 'builtin-demo' || scenario.kind === 'custom-lmp') {
      const demoArg: string | number[] =
        scenario.kind === 'builtin-demo'
          ? scenario.demo
          : Array.from(
              compileVanillaLmp({
                episode: scenario.episode,
                map: scenario.map,
                skill: scenario.skill,
                fastMonsters: scenario.fastMonsters,
                respawnMonsters: scenario.respawnMonsters,
                noMonsters: scenario.noMonsters,
                cmds: scenario.timeline.cmds,
              }),
            );

      await this.page.evaluate(
        ({ arg, sz, msg }) => {
          const dev = (window as unknown as {
            __dev: { loadDemo: (a: string | number[], o: { screenSize: number; showMessages: boolean }) => void };
          }).__dev;
          dev.loadDemo(arg, { screenSize: sz, showMessages: msg });
        },
        { arg: demoArg, sz: screenSize, msg: showMessages },
      );

      let currentTic = 0;
      for (const targetTic of captureTics) {
        const delta = targetTic - currentTic;
        if (delta > 0) {
          await this.page.evaluate((n: number) => {
            const dev = (window as unknown as { __dev: { stepDemoTics: (c: number) => void } }).__dev;
            dev.stepDemoTics(n);
          }, delta);
          currentTic = targetTic;
        }
        await captureCurrent(targetTic, `tic_${String(targetTic).padStart(6, '0')}.png`);
      }
    } else if (scenario.kind === 'scripted') {
      const mapName = `E${scenario.episode}M${scenario.map}`;
      await this.page.evaluate(
        ({ map, skill, fastMonsters, respawnMonsters, noMonsters, sz, msg, autoAim }) => {
          const dev = (window as unknown as {
            __dev: {
              startScenario: (o: {
                map: string;
                skill: number;
                fastMonsters?: boolean;
                respawnMonsters?: boolean;
                noMonsters?: boolean;
                screenSize: number;
                showMessages: boolean;
                autoAim?: boolean;
              }) => void;
            };
          }).__dev;
          dev.startScenario({
            map,
            skill,
            fastMonsters,
            respawnMonsters,
            noMonsters,
            screenSize: sz,
            showMessages: msg,
            autoAim,
          });
        },
        {
          map: mapName,
          skill: scenario.skill ?? 2,
          fastMonsters: scenario.fastMonsters,
          respawnMonsters: scenario.respawnMonsters,
          noMonsters: scenario.noMonsters,
          sz: screenSize,
          msg: showMessages,
          autoAim: scenario.autoAim,
        },
      );

      const eventsByTic = new Map<number, Array<{ kind: 'cheat'; text: string } | { kind: 'key'; keycode: number }>>();
      for (const ev of scenario.timeline.events) {
        const list = eventsByTic.get(ev.tic) ?? [];
        if (ev.kind === 'cheat') list.push({ kind: 'cheat', text: ev.text });
        else list.push({ kind: 'key', keycode: ev.keycode });
        eventsByTic.set(ev.tic, list);
      }

      const maxTic = captureTics.length > 0 ? captureTics[captureTics.length - 1] : scenario.timeline.cmds.length;
      const captureSet = new Set(captureTics);

      // Step in batches between capture points to minimize Playwright IPC overhead.
      let cursor = 0;
      for (const targetTic of captureTics) {
        const batch: Array<{
          cmd: { forwardMove: number; sideMove: number; angleTurn: number; buttons: number };
          events: Array<{ kind: 'cheat'; text: string } | { kind: 'key'; keycode: number }>;
        }> = [];
        while (cursor < targetTic && cursor < maxTic) {
          batch.push({
            cmd: scenario.timeline.cmds[cursor] ?? { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 },
            events: eventsByTic.get(cursor) ?? [],
          });
          cursor++;
        }
        if (batch.length > 0) {
          await this.page.evaluate((steps) => {
            const dev = (window as unknown as {
              __dev: {
                stepScenarioTic: (
                  cmd: { forwardMove: number; sideMove: number; angleTurn: number; buttons: number },
                  events: Array<{ kind: 'cheat'; text: string } | { kind: 'key'; keycode: number }>,
                ) => void;
              };
            }).__dev;
            for (const s of steps) {
              dev.stepScenarioTic(s.cmd, s.events);
            }
          }, batch);
        }
        if (captureSet.has(targetTic)) {
          await captureCurrent(targetTic, `tic_${String(targetTic).padStart(6, '0')}.png`);
        }
      }
    }

    return {
      backend: this.backend,
      frames,
      durationMs: performance.now() - t0,
    };
  }

  async close(): Promise<void> {
    await this.browser.close();
    await new Promise<void>((res) => this.server.close(() => res()));
  }
}
