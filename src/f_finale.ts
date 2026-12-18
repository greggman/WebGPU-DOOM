// Episode finale sequence. Ported from linuxdoom-1.10/f_finale.c.
//
// Stage 0 (F_TextWrite): tiles the episode's flat (FLOOR4_8 for Episode 1) across
// 320x200 and reveals the victory text one character every TEXTSPEED (3) tics at
// 35Hz. Fire/use/click skips straight to the full text, and a second press (or
// waiting TEXTWAIT tics after completion) wipes to Stage 1.
// Stage 1 (F_Drawer): displays the episode victory splash (HELP2 in shareware,
// CREDIT in registered/retail Doom 1). Pressing fire/use/click finishes.

import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';

export const TEXTSPEED = 3;
export const TEXTWAIT = 250;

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

/** Splash patch lumps used in stage 1 of finales. */
export function finaleLumps(): string[] {
  return ['HELP2', 'CREDIT', 'VICTORY2', 'ENDPIC'];
}

export interface FinaleStart {
  /** 1-based episode number (1..4). Defaults to 1. */
  episode?: number;
  /** True when running shareware doom1.wad (shows HELP2 instead of CREDIT). */
  shareware?: boolean;
}

export interface Finale {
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
  draw(patchOf: Map<string, IndexedImage>): Quad[];
}

export function createFinale(): Finale {
  let stage: 0 | 1 = 0;
  let count = 0;
  let done = false;
  let flat = 'FLOOR4_8';
  let splash = 'HELP2';
  let text = E1TEXT;
  let wipePending = false;

  function visibleCharCount(): number {
    const c = Math.floor((count - 10) / TEXTSPEED);
    if (c <= 0) return 0;
    return c > text.length ? text.length : c;
  }

  function enterStage1(): void {
    stage = 1;
    count = 0;
    wipePending = true;
  }

  return {
    get stage() { return stage; },
    get count() { return count; },
    get done() { return done; },
    get flat() { return flat; },
    get splash() { return splash; },
    get text() { return text; },
    get visibleChars() { return visibleCharCount(); },

    start(opts: FinaleStart = {}): void {
      const ep = Math.max(1, Math.min(4, opts.episode ?? 1));
      const shareware = opts.shareware ?? true;
      stage = 0;
      count = 0;
      done = false;
      wipePending = false;
      text = EP_TEXTS[ep - 1] ?? E1TEXT;
      flat = EP_FLATS[ep - 1] ?? 'FLOOR4_8';
      if (ep === 1) splash = shareware ? 'HELP2' : 'CREDIT';
      else if (ep === 2) splash = 'VICTORY2';
      else if (ep === 4) splash = 'ENDPIC';
      else splash = 'CREDIT';
    },

    tick(): void {
      if (done) return;
      count++;
      if (stage === 0 && count > text.length * TEXTSPEED + TEXTWAIT) {
        enterStage1();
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
      } else {
        done = true;
      }
    },

    consumeWipe(): boolean {
      if (!wipePending) return false;
      wipePending = false;
      return true;
    },

    draw(patchOf: Map<string, IndexedImage>): Quad[] {
      if (stage === 1) {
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
