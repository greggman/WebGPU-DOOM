// Automated setup & incremental builder for the headless native original DOOM
// reference engine (unmodified Chocolate Doom 3.1.1 + our pure-C headless
// capture driver, zero SDL/CMake/Homebrew dependencies — only cc + zlib + libm).

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const CHOCOLATE_DOOM_TAG = 'chocolate-doom-3.1.1';
export const CHOCOLATE_DOOM_REPO = 'https://github.com/chocolate-doom/chocolate-doom.git';
/** Commit the chocolate-doom-3.1.1 tag points at; reused checkouts must be exactly this. */
export const CHOCOLATE_DOOM_COMMIT = '410d96855b5df5410ff591a90efeafa889119224';

/** Core shared Chocolate Doom sources (platform I/O & networking replaced by headless_driver.c). */
const SHARED_SOURCES = [
  'src/aes_prng.c',
  'src/d_event.c',
  'src/d_iwad.c',
  'src/d_mode.c',
  'src/deh_io.c',
  'src/deh_main.c',
  'src/deh_mapping.c',
  'src/deh_str.c',
  'src/deh_text.c',
  'src/i_glob.c',
  'src/m_argv.c',
  'src/m_bbox.c',
  'src/m_cheat.c',
  'src/m_config.c',
  'src/m_controls.c',
  'src/m_fixed.c',
  'src/m_misc.c',
  'src/memio.c',
  'src/sha1.c',
  'src/tables.c',
  'src/v_diskicon.c',
  'src/v_video.c',
  'src/w_checksum.c',
  'src/w_file.c',
  'src/w_file_posix.c',
  'src/w_file_stdc.c',
  'src/w_main.c',
  'src/w_merge.c',
  'src/w_wad.c',
  'src/z_zone.c',
];

/** Vanilla Doom 1.9 playsim + software renderer + HUD/status bar/automap sources. */
const DOOM_SOURCES = [
  'src/doom/am_map.c',
  'src/doom/d_items.c',
  'src/doom/d_main.c',
  'src/doom/d_net.c',
  'src/doom/deh_ammo.c',
  'src/doom/deh_bexstr.c',
  'src/doom/deh_cheat.c',
  'src/doom/deh_doom.c',
  'src/doom/deh_frame.c',
  'src/doom/deh_misc.c',
  'src/doom/deh_ptr.c',
  'src/doom/deh_sound.c',
  'src/doom/deh_thing.c',
  'src/doom/deh_weapon.c',
  'src/doom/doom_icon.c',
  'src/doom/doomdef.c',
  'src/doom/doomstat.c',
  'src/doom/dstrings.c',
  'src/doom/f_finale.c',
  'src/doom/f_wipe.c',
  'src/doom/g_game.c',
  'src/doom/hu_lib.c',
  'src/doom/hu_stuff.c',
  'src/doom/info.c',
  'src/doom/m_menu.c',
  'src/doom/m_random.c',
  'src/doom/p_ceilng.c',
  'src/doom/p_doors.c',
  'src/doom/p_enemy.c',
  'src/doom/p_floor.c',
  'src/doom/p_inter.c',
  'src/doom/p_lights.c',
  'src/doom/p_map.c',
  'src/doom/p_maputl.c',
  'src/doom/p_mobj.c',
  'src/doom/p_plats.c',
  'src/doom/p_pspr.c',
  'src/doom/p_saveg.c',
  'src/doom/p_setup.c',
  'src/doom/p_sight.c',
  'src/doom/p_spec.c',
  'src/doom/p_switch.c',
  'src/doom/p_telept.c',
  'src/doom/p_tick.c',
  'src/doom/p_user.c',
  'src/doom/r_bsp.c',
  'src/doom/r_data.c',
  'src/doom/r_draw.c',
  'src/doom/r_main.c',
  'src/doom/r_plane.c',
  'src/doom/r_segs.c',
  'src/doom/r_sky.c',
  'src/doom/r_things.c',
  'src/doom/s_sound.c',
  'src/doom/sounds.c',
  'src/doom/st_lib.c',
  'src/doom/st_stuff.c',
  'src/doom/statdump.c',
  'src/doom/wi_stuff.c',
];

export interface NativeBuildOptions {
  repoRoot: string;
  forceRebuild?: boolean;
  quiet?: boolean;
}

export function resolveChocolateDoomSrc(): string {
  const override = process.env.CHOCOLATE_DOOM_SRC?.trim();
  if (override) return resolve(override);
  return join(homedir(), 'src', 'chocolate-doom+chocolate-doom');
}

export function resolveNativeBinaryPath(repoRoot: string): string {
  return join(repoRoot, '.visual-regression', 'bin', 'doom-native-capture');
}

function findCompiler(): string {
  const candidates = [process.env.CC, 'clang', 'cc', 'gcc'].filter((c): c is string => Boolean(c));
  for (const cc of candidates) {
    const res = spawnSync(cc, ['--version'], { stdio: 'ignore' });
    if (res.status === 0) return cc;
  }
  throw new Error(
    'No C compiler found (tried $CC, clang, cc, gcc). Install Xcode Command Line Tools (macOS: xcode-select --install) or gcc/clang (Linux).',
  );
}

/**
 * On macOS with multiple Xcode/CLT installs, `clang` may come from an older Xcode
 * while CommandLineTools/SDKs/MacOSX.sdk points at a newer SDK whose `.tbd` files
 * contain architectures unknown to that `ld`. Match `-isysroot` to the active
 * `xcode-select -p` developer dir when its MacOSX.sdk exists.
 */
function resolveMacOsSysrootFlags(): string[] {
  if (process.platform !== 'darwin') return [];
  if (process.env.SDKROOT && existsSync(process.env.SDKROOT)) {
    return ['-isysroot', process.env.SDKROOT];
  }
  const devRes = spawnSync('xcode-select', ['-p'], { encoding: 'utf8' });
  if (devRes.status === 0) {
    const devDir = devRes.stdout.trim();
    const matchedSdk = join(devDir, 'Platforms', 'MacOSX.platform', 'Developer', 'SDKs', 'MacOSX.sdk');
    if (existsSync(matchedSdk)) {
      return ['-isysroot', matchedSdk];
    }
  }
  return [];
}

function computeDriverFingerprint(nativeDir: string, chocolateSrc: string): string {
  const hash = createHash('sha256');
  hash.update(CHOCOLATE_DOOM_TAG);
  hash.update(CHOCOLATE_DOOM_COMMIT);
  hash.update(chocolateSrc);
  const files = [
    join(nativeDir, 'headless_driver.c'),
    join(nativeDir, 'shim', 'config.h'),
    join(nativeDir, 'shim', 'SDL.h'),
    join(nativeDir, 'shim', 'SDL_endian.h'),
    join(nativeDir, 'shim', 'SDL_stdinc.h'),
    join(nativeDir, 'shim', 'SDL_filesystem.h'),
    join(nativeDir, 'shim', 'SDL_keycode.h'),
    join(nativeDir, 'shim', 'SDL_gamecontroller.h'),
  ];
  for (const f of files) {
    hash.update(f);
    hash.update(readFileSync(f));
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Throws unless `chocolateSrc` is a git checkout of CHOCOLATE_DOOM_COMMIT with no
 * modified tracked files and no untracked C sources/headers under src/.
 */
function verifyChocolateDoomCheckout(chocolateSrc: string): void {
  const git = (args: string[]) =>
    spawnSync('git', ['-C', chocolateSrc, ...args], { encoding: 'utf8' });
  const head = git(['rev-parse', 'HEAD']);
  if (head.status !== 0) {
    throw new Error(
      `${chocolateSrc} is not a git checkout of ${CHOCOLATE_DOOM_TAG}; cannot verify it is the pinned reference. ` +
        'Delete it (or unset CHOCOLATE_DOOM_SRC) to let the harness clone a fresh copy.',
    );
  }
  const rev = head.stdout.trim();
  if (rev !== CHOCOLATE_DOOM_COMMIT) {
    throw new Error(
      `${chocolateSrc} is at ${rev}, not ${CHOCOLATE_DOOM_TAG} (${CHOCOLATE_DOOM_COMMIT}). ` +
        `Run \`git -C ${chocolateSrc} checkout ${CHOCOLATE_DOOM_TAG}\` or point CHOCOLATE_DOOM_SRC at a clean ${CHOCOLATE_DOOM_TAG} checkout.`,
    );
  }
  const status = git(['status', '--porcelain', '--untracked-files=all', '--', 'src']);
  if (status.status !== 0) {
    throw new Error(`git status failed in ${chocolateSrc}:\n${status.stderr}`);
  }
  const dirty = status.stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .filter((line) => !line.startsWith('?? ') || /\.[ch]$/.test(line));
  if (dirty.length > 0) {
    throw new Error(
      `${chocolateSrc} has local changes to ${CHOCOLATE_DOOM_TAG} sources, so it is not the unmodified reference:\n${dirty.join('\n')}`,
    );
  }
}

function ensureChocolateDoomClone(chocolateSrc: string, quiet: boolean): void {
  if (existsSync(chocolateSrc)) {
    verifyChocolateDoomCheckout(chocolateSrc);
    return;
  }
  mkdirSync(dirname(chocolateSrc), { recursive: true });
  if (!quiet) {
    console.log(`[native-doom] Cloning ${CHOCOLATE_DOOM_TAG} into ${chocolateSrc}...`);
  }
  execFileSync(
    'git',
    ['clone', '--depth', '1', '--branch', CHOCOLATE_DOOM_TAG, CHOCOLATE_DOOM_REPO, chocolateSrc],
    { stdio: quiet ? 'pipe' : 'inherit' },
  );
  verifyChocolateDoomCheckout(chocolateSrc);
}

export async function ensureNativeDoomBinary(opts: NativeBuildOptions): Promise<string> {
  const { repoRoot, forceRebuild = false, quiet = false } = opts;
  const binPath = resolveNativeBinaryPath(repoRoot);
  const stampPath = `${binPath}.stamp`;
  const nativeDir = join(repoRoot, 'tools', 'visual-regression', 'native');
  const shimDir = join(nativeDir, 'shim');
  const objDir = join(repoRoot, '.visual-regression', 'obj');
  const chocolateSrc = resolveChocolateDoomSrc();

  ensureChocolateDoomClone(chocolateSrc, quiet);

  const fingerprint = computeDriverFingerprint(nativeDir, chocolateSrc);
  // Objects are only reusable if they were compiled under the same fingerprint
  // (driver, shim headers, upstream revision); otherwise rebuild every object.
  const objStampPath = join(objDir, '.fingerprint');
  const objsCurrent =
    existsSync(objStampPath) && readFileSync(objStampPath, 'utf8').trim() === fingerprint;
  if (!forceRebuild && existsSync(binPath) && existsSync(stampPath)) {
    const existing = readFileSync(stampPath, 'utf8').trim();
    if (existing === fingerprint) return binPath;
  }

  const cc = findCompiler();
  const sysrootFlags = resolveMacOsSysrootFlags();
  mkdirSync(dirname(binPath), { recursive: true });
  mkdirSync(objDir, { recursive: true });

  const commonFlags = [
    ...sysrootFlags,
    '-std=c99',
    '-O2',
    '-w', // suppress upstream Chocolate Doom warnings cleanly
    '-D_DEFAULT_SOURCE',
    '-D_POSIX_C_SOURCE=200809L',
    `-I${shimDir}`,
    `-I${join(chocolateSrc, 'src')}`,
    `-I${join(chocolateSrc, 'src', 'doom')}`,
  ];

  const allSources: Array<{ src: string; obj: string }> = [];
  for (const rel of [...SHARED_SOURCES, ...DOOM_SOURCES]) {
    const src = join(chocolateSrc, rel);
    const flatName = rel.replace(/[\\/]/g, '_') + '.o';
    allSources.push({ src, obj: join(objDir, flatName) });
  }
  allSources.push({
    src: join(nativeDir, 'headless_driver.c'),
    obj: join(objDir, 'headless_driver.c.o'),
  });

  // Compile only stale/missing translation units, in parallel batches across CPU cores.
  const toCompile = allSources.filter(({ src, obj }) => {
    if (forceRebuild || !objsCurrent || !existsSync(obj)) return true;
    return statSync(src).mtimeMs > statSync(obj).mtimeMs;
  });
  // Invalidate the object stamp before compiling so an interrupted build is never reused.
  rmSync(objStampPath, { force: true });

  if (!quiet) {
    console.log(
      `[native-doom] Building headless ${CHOCOLATE_DOOM_TAG} (${toCompile.length} files via ${cc})...`,
    );
  }

  const t0 = performance.now();
  const concurrency = Math.max(2, Math.min(cpus().length, 8));
  const { spawn } = await import('node:child_process');

  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < toCompile.length) {
      const item = toCompile[cursor++];
      await new Promise<void>((res, rej) => {
        const child = spawn(cc, [...commonFlags, '-c', item.src, '-o', item.obj], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += String(d); });
        child.on('error', rej);
        child.on('close', (code) => {
          if (code === 0) res();
          else rej(new Error(`Compile failed for ${item.src} (exit ${code}):\n${stderr}`));
        });
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, toCompile.length)) }, () => worker()));

  const linkRes = spawnSync(
    cc,
    [...sysrootFlags, '-O2', ...allSources.map((s) => s.obj), '-lz', '-lm', '-o', binPath],
    { encoding: 'utf8' },
  );
  if (linkRes.status !== 0) {
    throw new Error(`Link failed for ${binPath} (exit ${linkRes.status}):\n${linkRes.stderr}`);
  }

  writeFileSync(objStampPath, `${fingerprint}\n`, 'utf8');
  writeFileSync(stampPath, `${fingerprint}\n`, 'utf8');
  if (!quiet) {
    const sec = ((performance.now() - t0) / 1000).toFixed(2);
    console.log(`[native-doom] Built ${binPath} in ${sec}s.`);
  }
  return binPath;
}

// Allow standalone CLI execution: node .setup-native.mjs [--force]
const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('setup-native.ts') || process.argv[1].endsWith('setup-native.mjs'));

if (isMain) {
  const force = process.argv.includes('--force');
  ensureNativeDoomBinary({ repoRoot: process.cwd(), forceRebuild: force }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
