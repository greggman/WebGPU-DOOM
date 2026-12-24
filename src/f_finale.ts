// Episode finale sequence. Ported from linuxdoom-1.10/f_finale.c.
//
// Stage 0 (F_TextWrite): tiles the episode's flat (FLOOR4_8 / SFLR6_1 /
// MFLR8_4 / MFLR8_3) across 320x200 and reveals the victory text one character
// every TEXTSPEED (3) tics at 35Hz. Fire/use/click skips straight to the full
// text, and a second press (or waiting TEXTWAIT tics after completion) wipes to
// Stage 1.
// Stage 1 (F_Drawer): displays the episode victory screen:
//   - Episode 1: HELP2 (shareware) or CREDIT (registered/retail)
//   - Episode 2: VICTORY2
//   - Episode 3: PFUB1 (meadow) -> wipe to PFUB2 (Daisy) + END0..END6 ("THE END")
//   - Episode 4: ENDPIC (Ultimate DOOM)

import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';
import { S_StartSound } from './s_sound.js';

export const TEXTSPEED = 3;
export const TEXTWAIT = 250;
const BUNNY_HOLD_TICS = 230;
const BUNNY_END_START = 360;
const BUNNY_END_STEP = 5;

// d_englsh.h episode victory texts.
export const E1TEXT =
  "Once you beat the big badasses and\n" +
  "clean out the moon base you're supposed\n" +
  "to win, aren't you? Aren't you? Where's\n" +
  "your fat reward and ticket home? What\n" +
  "the hell is this? It's not supposed to\n" +
  "end this way!\n" +
  "\n" +
  "It stinks like rotten meat, but looks\n" +
  "like the lost Deimos base.  Looks like\n" +
  "you're stuck on The Shores of Hell.\n" +
  "The only way out is through.\n" +
  "\n" +
  "To continue the DOOM experience, play\n" +
  "The Shores of Hell and its amazing\n" +
  "sequel, Inferno!";

export const E2TEXT =
  "You've done it! The hideous cyber-\n" +
  "demon lord that ruled the lost Deimos\n" +
  "moon base has been slain and you\n" +
  "are triumphant! But ... where are\n" +
  "you? You clamber to the edge of the\n" +
  "moon and look down to see the awful\n" +
  "truth.\n" +
  "\n" +
  "Deimos floats above Hell itself!\n" +
  "You've never heard of anyone escaping\n" +
  "from Hell, but you'll make the bastards\n" +
  "sorry they ever heard of you! Quickly,\n" +
  "you rappel down to  the surface of\n" +
  "Hell.\n" +
  "\n" +
  "Now, it's on to the final chapter of\n" +
  "DOOM! -- Inferno.";

export const E3TEXT =
  "The loathsome spiderdemon that\n" +
  "masterminded the invasion of the moon\n" +
  "bases and caused so much death has had\n" +
  "its ass kicked for all time.\n" +
  "\n" +
  "A hidden doorway opens and you enter.\n" +
  "You've proven too tough for Hell to\n" +
  "contain, and now Hell at last plays\n" +
  "fair -- for you emerge from the door\n" +
  "to see the green fields of Earth!\n" +
  "Home at last.\n" +
  "\n" +
  "You wonder what's been happening on\n" +
  "Earth while you were battling evil\n" +
  "unleashed. It's good that no Hell-\n" +
  "spawn could have come through that\n" +
  "door with you ...";

export const E4TEXT =
  "the spider mastermind must have sent forth\n" +
  "its legions of hellspawn before your\n" +
  "final confrontation with that terrible\n" +
  "beast from hell.  but you stepped forward\n" +
  "and brought forth eternal damnation and\n" +
  "suffering upon the horde as a true hero\n" +
  "would in the face of something so evil.\n" +
  "\n" +
  "besides, someone was gonna pay for what\n" +
  "happened to daisy, your pet rabbit.\n" +
  "\n" +
  "but now, you see spread before you more\n" +
  "potential pain and gibbitude as a nation\n" +
  "of demons run amok among our cities.\n" +
  "\n" +
  "next stop, hell on earth!";

const EP_TEXTS = [E1TEXT, E2TEXT, E3TEXT, E4TEXT];
const EP_FLATS = ['FLOOR4_8', 'SFLR6_1', 'MFLR8_4', 'MFLR8_3'];

/** Flat lumps used as tiled backgrounds in finales. */
export function finaleFlats(): string[] {
  return [...EP_FLATS];
}

/** Splash patch lumps used in stage 1 of finales across Episodes 1-4. */
export function finaleLumps(): string[] {
  return [
    'HELP2', 'CREDIT', 'VICTORY2', 'ENDPIC',
    'PFUB1', 'PFUB2',
    'END0', 'END1', 'END2', 'END3', 'END4', 'END5', 'END6',
  ];
}

export interface FinaleStart {
  /** 1-based episode number (1..4). Defaults to 1. */
  episode?: number;
  /** True when running shareware doom1.wad (shows HELP2 instead of CREDIT). */
  shareware?: boolean;
}

export interface Finale {
  readonly episode: number;
  readonly stage: 0 | 1;
  readonly count: number;
  readonly done: boolean;
  readonly flat: string;
  readonly splash: string;
  readonly text: string;
  readonly visibleChars: number;
  start(opts?: FinaleStart): void;
  tick(): void;
  advance(): void;
  consumeWipe(): boolean;
  /** Returns a new music lump name once when a stage transition changes music (e.g. D_BUNNY). */
  consumeMusicChange(): string | null;
  draw(patchOf: Map<string, IndexedImage>): Quad[];
}

export function createFinale(): Finale {
  let episode = 1;
  let stage: 0 | 1 = 0;
  let count = 0;
  let done = false;
  let flat = 'FLOOR4_8';
  let splash = 'HELP2';
  let text = E1TEXT;
  let wipePending = false;
  let musicPending: string | null = null;
  let bunnyRevealed = false;
  let bunnyEndStage = -1;

  function visibleCharCount(): number {
    const c = Math.floor((count - 10) / TEXTSPEED);
    if (c <= 0) return 0;
    return c > text.length ? text.length : c;
  }

  function enterStage1(): void {
    stage = 1;
    count = 0;
    bunnyRevealed = false;
    bunnyEndStage = -1;
    wipePending = true;
    if (episode === 3) {
      musicPending = 'D_BUNNY';
    }
  }

  return {
    get episode() { return episode; },
    get stage() { return stage; },
    get count() { return count; },
    get done() { return done; },
    get flat() { return flat; },
    get splash() { return splash; },
    get text() { return text; },
    get visibleChars() { return visibleCharCount(); },

    start(opts: FinaleStart = {}): void {
      episode = Math.max(1, Math.min(4, opts.episode ?? 1));
      const shareware = opts.shareware ?? true;
      stage = 0;
      count = 0;
      done = false;
      wipePending = false;
      musicPending = null;
      bunnyRevealed = false;
      bunnyEndStage = -1;
      text = EP_TEXTS[episode - 1] ?? E1TEXT;
      flat = EP_FLATS[episode - 1] ?? 'FLOOR4_8';
      if (episode === 1) splash = shareware ? 'HELP2' : 'CREDIT';
      else if (episode === 2) splash = 'VICTORY2';
      else if (episode === 3) splash = 'PFUB1';
      else if (episode === 4) splash = 'ENDPIC';
      else splash = 'CREDIT';
    },

    tick(): void {
      if (done) return;
      count++;
      if (stage === 0 && count > text.length * TEXTSPEED + TEXTWAIT) {
        enterStage1();
      } else if (stage === 1 && episode === 3) {
        if (!bunnyRevealed && count >= BUNNY_HOLD_TICS) {
          bunnyRevealed = true;
          wipePending = true;
        }
        if (bunnyRevealed && count >= BUNNY_END_START) {
          const nextEnd = Math.min(6, Math.floor((count - BUNNY_END_START) / BUNNY_END_STEP));
          if (nextEnd > bunnyEndStage) {
            bunnyEndStage = nextEnd;
            if (bunnyEndStage > 0) S_StartSound(null, 'sfx_pistol');
          }
        }
      }
    },

    advance(): void {
      if (done) return;
      if (stage === 0) {
        if (visibleCharCount() < text.length) {
          // First press while still crawling reveals the complete text immediately.
          count = 10 + text.length * TEXTSPEED;
        } else {
          // Pressing once the text is complete transitions immediately to stage 1.
          enterStage1();
        }
      } else if (episode === 3 && !bunnyRevealed) {
        bunnyRevealed = true;
        count = BUNNY_END_START;
        bunnyEndStage = 6;
        wipePending = true;
      } else {
        done = true;
      }
    },

    consumeWipe(): boolean {
      if (!wipePending) return false;
      wipePending = false;
      return true;
    },

    consumeMusicChange(): string | null {
      const m = musicPending;
      musicPending = null;
      return m;
    },

    draw(patchOf: Map<string, IndexedImage>): Quad[] {
      if (stage === 1) {
        if (episode === 3 && patchOf.has('PFUB1') && patchOf.has('PFUB2')) {
          const bg = bunnyRevealed ? 'PFUB2' : 'PFUB1';
          const quads: Quad[] = [{ name: bg, x: 0, y: 0 }];
          if (bunnyRevealed && bunnyEndStage >= 0) {
            const endName = `END${Math.min(6, bunnyEndStage)}`;
            if (patchOf.has(endName)) {
              quads.push({ name: endName, x: (320 - 13 * 8) >> 1, y: (200 - 8 * 8) >> 1 });
            }
          }
          return quads;
        }
        const name = patchOf.has(splash) ? splash : (patchOf.has('CREDIT') ? 'CREDIT' : 'HELP2');
        return [{ name, x: 0, y: 0 }];
      }

      const quads: Quad[] = [];
      // Tile the 64x64 flat across the 320x200 virtual screen (F_TextWrite).
      const bg = patchOf.has(flat) ? flat : 'FLOOR4_8';
      if (patchOf.has(bg)) {
        for (let y = 0; y < 200; y += 64) {
          for (let x = 0; x < 320; x += 64) {
            quads.push({ name: bg, x, y });
          }
        }
      }

      // Draw up to visibleCharCount() characters starting at (10, 10) (F_TextWrite).
      let cx = 10;
      let cy = 10;
      const limit = visibleCharCount();
      for (let i = 0; i < limit; i++) {
        const ch = text[i];
        if (ch === '\n') {
          cx = 10;
          cy += 11;
          continue;
        }
        const code = ch.toUpperCase().charCodeAt(0);
        if (code < 33 || code > 95) {
          cx += 4;
          continue;
        }
        const name = `STCFN${String(code).padStart(3, '0')}`;
        const img = patchOf.get(name);
        if (!img) {
          cx += 4;
          continue;
        }
        if (cx + img.width > 320) continue;
        quads.push({ name, x: cx, y: cy });
        cx += img.width;
      }

      return quads;
    },
  };
}
