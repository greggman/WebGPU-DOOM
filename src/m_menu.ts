// The menu system. Ported from linuxdoom-1.10/m_menu.c.
//
// Menus are graphic patches (M_NGAME, M_OPTION, M_LOADG, M_SAVEG, ...) stacked
// at LINEHEIGHT intervals, with an animated skull cursor (M_SKULL1/2) to the
// left of the current item. Main -> New Game -> skill, Main -> Options -> the
// volume / screen-size / mouse / messages controls (drawn with DOOM's thermo
// sliders), and Main -> Load Game / Save Game -> 6 persistent save slots with
// editable descriptions, plus F2/F3/F6/F9 shortcuts and centered modal prompts.

import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';
import { drawText, textWidth } from './st_stuff.js';
import { S_StartSound } from './s_sound.js';
import { SAVE_SLOTS, SAVE_DESC_MAX } from './p_saveg.js';
import { SK_NIGHTMARE } from './p_local.js';

const LINEHEIGHT = 16;
const SKULLXOFF = -32;
const LOAD_X = 80;
const LOAD_Y = 54;
const SAVE_BOX_MAX_WIDTH = 180; // m_menu.c: M_StringWidth(savegamestrings[saveSlot]) < 180

// d_englsh.h strings
export const EMPTY_SLOT_TEXT = 'empty slot';
export const SAVEDEAD_MSG = "you can't save if you aren't playing!\n\npress a key.";
export const QSAVESPOT_MSG = "you haven't picked a quicksave slot yet!\n\npress a key.";
const SAVE_FAIL_MSG = 'could not save game!\nstorage unavailable.\n\npress a key.';
const LOAD_FAIL_MSG = 'could not load saved game!\n\npress a key.';

const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock',
]);

/** d_englsh.h NIGHTMARE — verbatim vanilla confirmation prompt. */
export const NIGHTMARE_PROMPT =
  "are you sure? this skill level\nisn't even remotely fair.\n\npress y or n.";

/** Every menu graphic lump — handed to the HUD atlas builder. */
export function menuLumps(): string[] {
  return [
    'M_DOOM', 'M_NEWG', 'M_SKILL', 'M_PAUSE',
    'M_NGAME', 'M_OPTION', 'M_LOADG', 'M_SAVEG', 'M_RDTHIS', 'M_QUITG',
    'M_JKILL', 'M_ROUGH', 'M_HURT', 'M_ULTRA', 'M_NMARE',
    'M_SKULL1', 'M_SKULL2',
    'M_OPTTTL', 'M_MESSG', 'M_MSGON', 'M_MSGOFF', 'M_DETAIL', 'M_GDHIGH', 'M_GDLOW',
    'M_SCRNSZ', 'M_MSENS', 'M_SVOL', 'M_SFXVOL', 'M_MUSVOL',
    'M_THERML', 'M_THERMM', 'M_THERMR', 'M_THERMO',
    'M_SGTTL', 'M_LGTTL', 'M_LSLEFT', 'M_LSCNTR', 'M_LSRGHT',
  ];
}

interface MenuItem {
  lump?: string;
  /** Enter / fire. */
  action?: (menu: Menu) => void;
  /** Left/Right adjust a value drawn as a thermo one line below the label. */
  slider?: { value: () => number; width: number; move: (dir: number) => void };
  /** An on/off or hi/lo patch drawn to the right of the label, at label x + dx. */
  indicator?: () => string;
  indicatorX?: number;
}
interface MenuDef {
  id: 'main' | 'skill' | 'options' | 'sound' | 'load' | 'save';
  title?: { lump: string; x: number; y: number };
  subTitle?: { lump: string; x: number; y: number };
  x: number;
  y: number;
  items: MenuItem[];
  lastOn: number;
  isSaveLoad?: boolean;
}

export interface MenuHooks {
  /** Start a new game at the given skill (0..4) on E1M1. */
  newGame: (skill: number) => void;
  /** Called whenever the menu transitions between open and closed. */
  onActiveChange?: (active: boolean) => void;
  /** Sound/music gain, 0..1. */
  setSfxVolume?: (v01: number) => void;
  setMusicVolume?: (v01: number) => void;
  /** Screen-size slider at max hides the status bar (screenblocks 11). */
  setStatusBar?: (visible: boolean) => void;
  /** Head-up message display on/off. */
  setMessages?: (on: boolean) => void;
  /** Mouse look sensitivity, 0..9. */
  setMouseSens?: (v: number) => void;
  /** True only during live gameplay while the player is alive. */
  canSave?: () => boolean;
  /** Return descriptions for slots 0..5 (null for empty slots). */
  getSaveSlots?: () => (string | null)[];
  /** Persist the current game to slot 0..5 with description; true on success. */
  saveGame?: (slot: number, description: string) => boolean;
  /** Restore a saved game from slot 0..5; true on success. */
  loadGame?: (slot: number) => boolean;
  /** Called whenever a menu or modal prompt opens (e.g. to clear held keys). */
  onOpen?: () => void;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export class Menu {
  active = false;
  private stack: MenuDef[] = [];
  private itemOn = 0;
  private skullTic = 0;
  private whichSkull = 0;

  // Option state (m_menu.c / m_misc.c defaults). Screen size 0..8 maps to
  // screenblocks 3..11; the vanilla default is screenblocks 9 (slider 6).
  private sfxVol = 8;
  private musVol = 8;
  private screenSize = 6;
  private mouseSens = 5;
  private messagesOn = true;
  private detail = 0;

  // Save/load slot UI state (m_menu.c).
  private saveStrings: string[] = Array.from({ length: SAVE_SLOTS }, () => EMPTY_SLOT_TEXT);
  private slotOccupied: boolean[] = Array.from({ length: SAVE_SLOTS }, () => false);
  private saveStringEnter = false;
  private saveSlot = 0;
  private saveOldString = '';
  /** -1 = none chosen yet, -2 = picking one on next save, 0..5 = chosen slot. */
  private quickSaveSlot = -1;

  // Centered modal message state (m_menu.c M_StartMessage).
  private _messageText: string | null = null;
  private messageNeedsInput = false;
  private messageHandler: ((confirmed: boolean) => void) | null = null;
  private messageLastMenuActive = false;

  /** Active modal message text (e.g. Nightmare! or Save/Load prompts), or null. */
  get messageText(): string | null { return this._messageText; }

  private readonly mainDef: MenuDef;
  private readonly skillDef: MenuDef;
  private readonly optionsDef: MenuDef;
  private readonly soundDef: MenuDef;
  private readonly loadDef: MenuDef;
  private readonly saveDef: MenuDef;

  constructor(private hooks: MenuHooks) {
    this.skillDef = {
      id: 'skill',
      title: { lump: 'M_NEWG', x: 96, y: 14 },
      subTitle: { lump: 'M_SKILL', x: 54, y: 38 },
      x: 48, y: 63,
      lastOn: 2,
      items: [
        { lump: 'M_JKILL', action: () => this.choose(0) },
        { lump: 'M_ROUGH', action: () => this.choose(1) },
        { lump: 'M_HURT', action: () => this.choose(2) },
        { lump: 'M_ULTRA', action: () => this.choose(3) },
        { lump: 'M_NMARE', action: () => this.choose(4) },
      ],
    };
    this.soundDef = {
      id: 'sound',
      title: { lump: 'M_SVOL', x: 60, y: 38 },
      x: 80, y: 64,
      lastOn: 0,
      items: [
        { lump: 'M_SFXVOL', slider: { value: () => this.sfxVol, width: 16, move: (d) => this.setSfx(this.sfxVol + d) } },
        { lump: 'M_MUSVOL', slider: { value: () => this.musVol, width: 16, move: (d) => this.setMus(this.musVol + d) } },
      ],
    };
    this.optionsDef = {
      id: 'options',
      title: { lump: 'M_OPTTTL', x: 108, y: 15 },
      x: 60, y: 37,
      lastOn: 0,
      items: [
        { lump: 'M_MESSG', indicator: () => (this.messagesOn ? 'M_MSGON' : 'M_MSGOFF'), action: () => this.toggleMessages() },
        { lump: 'M_DETAIL', indicator: () => (this.detail ? 'M_GDLOW' : 'M_GDHIGH'), indicatorX: 175, action: () => { this.detail ^= 1; } },
        { lump: 'M_SCRNSZ', slider: { value: () => this.screenSize, width: 9, move: (d) => this.setScreen(this.screenSize + d) } },
        { lump: 'M_MSENS', slider: { value: () => this.mouseSens, width: 10, move: (d) => this.setSens(this.mouseSens + d) } },
        { lump: 'M_SVOL', action: () => this.push(this.soundDef) },
      ],
    };
    this.loadDef = {
      id: 'load',
      title: { lump: 'M_LGTTL', x: 72, y: 28 },
      x: LOAD_X, y: LOAD_Y,
      lastOn: 0,
      isSaveLoad: true,
      items: Array.from({ length: SAVE_SLOTS }, (_, slot) => ({
        action: () => this.loadSelect(slot),
      })),
    };
    this.saveDef = {
      id: 'save',
      title: { lump: 'M_SGTTL', x: 72, y: 28 },
      x: LOAD_X, y: LOAD_Y,
      lastOn: 0,
      isSaveLoad: true,
      items: Array.from({ length: SAVE_SLOTS }, (_, slot) => ({
        action: () => this.saveSelect(slot),
      })),
    };
    this.mainDef = {
      id: 'main',
      title: { lump: 'M_DOOM', x: 94, y: 2 },
      x: 97, y: 64,
      lastOn: 0,
      items: [
        { lump: 'M_NGAME', action: () => this.push(this.skillDef, 2) },
        { lump: 'M_OPTION', action: () => this.push(this.optionsDef) },
        { lump: 'M_LOADG', action: () => this.openLoadMenu() },
        { lump: 'M_SAVEG', action: () => this.openSaveMenu() },
        { lump: 'M_RDTHIS', action: () => {} },
        { lump: 'M_QUITG', action: () => {} },
      ],
    };

    // Push the defaults through to the engine so the sliders reflect reality.
    hooks.setSfxVolume?.(this.sfxVol / 15);
    hooks.setMusicVolume?.(this.musVol / 15);
    hooks.setMouseSens?.(this.mouseSens);
    hooks.setStatusBar?.(this.screenSize < 8);
    hooks.setMessages?.(this.messagesOn);
  }

  // --- state inspection (for input guards & automated tests) --------------
  isTyping(): boolean { return this.saveStringEnter; }
  hasMessage(): boolean { return this._messageText !== null; }
  currentMessage(): string | null { return this._messageText; }
  currentMenuId(): MenuDef['id'] | null { return this.active && this.stack.length ? this.current.id : null; }
  selectedIndex(): number { return this.itemOn; }
  slotLabels(): readonly string[] { return this.saveStrings; }

  // --- option setters (clamp, apply, and click) --------------------------
  private setSfx(v: number): void { this.sfxVol = clamp(v, 0, 15); this.hooks.setSfxVolume?.(this.sfxVol / 15); }
  private setMus(v: number): void { this.musVol = clamp(v, 0, 15); this.hooks.setMusicVolume?.(this.musVol / 15); }
  private setSens(v: number): void { this.mouseSens = clamp(v, 0, 9); this.hooks.setMouseSens?.(this.mouseSens); }
  private setScreen(v: number): void { this.screenSize = clamp(v, 0, 8); this.hooks.setStatusBar?.(this.screenSize < 8); }
  private toggleMessages(): void { this.messagesOn = !this.messagesOn; this.hooks.setMessages?.(this.messagesOn); }

  private canSaveNow(): boolean {
    return this.hooks.canSave ? this.hooks.canSave() : false;
  }

  private readSaveStrings(): void {
    const slots = this.hooks.getSaveSlots?.() ?? [];
    for (let i = 0; i < SAVE_SLOTS; i++) {
      const desc = slots[i];
      if (desc && desc.length > 0) {
        this.saveStrings[i] = desc;
        this.slotOccupied[i] = true;
      } else {
        this.saveStrings[i] = EMPTY_SLOT_TEXT;
        this.slotOccupied[i] = false;
      }
    }
  }

  private setActive(next: boolean): void {
    const prev = this.active;
    this.active = next;
    if (prev !== next) this.hooks.onActiveChange?.(next);
  }

  private startMessage(text: string, handler: ((confirmed: boolean) => void) | null, needsInput: boolean): void {
    this.messageLastMenuActive = this.active;
    this._messageText = text;
    this.messageHandler = handler;
    this.messageNeedsInput = needsInput;
    this.setActive(true);
    this.hooks.onOpen?.();
  }

  private openLoadMenu(): void {
    this.readSaveStrings();
    this.push(this.loadDef, this.loadDef.lastOn);
  }

  private openSaveMenu(): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startMessage(SAVEDEAD_MSG, null, false);
      return;
    }
    this.readSaveStrings();
    this.push(this.saveDef, this.saveDef.lastOn);
  }

  private openSaveMenuFromHotkey(): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startMessage(SAVEDEAD_MSG, null, false);
      return;
    }
    this.readSaveStrings();
    this.stack = [this.mainDef, this.saveDef];
    this.itemOn = this.saveDef.lastOn;
    this.setActive(true);
    this.hooks.onOpen?.();
    S_StartSound(null, 'sfx_swtchn');
  }

  private openLoadMenuFromHotkey(): void {
    this.readSaveStrings();
    this.stack = [this.mainDef, this.loadDef];
    this.itemOn = this.loadDef.lastOn;
    this.setActive(true);
    this.hooks.onOpen?.();
    S_StartSound(null, 'sfx_swtchn');
  }

  private quickSave(): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startMessage(SAVEDEAD_MSG, null, false);
      return;
    }
    this.readSaveStrings();
    if (this.quickSaveSlot < 0) {
      this.stack = [this.mainDef, this.saveDef];
      this.itemOn = this.saveDef.lastOn;
      this.quickSaveSlot = -2; // next saved slot becomes the quick-save slot
      this.setActive(true);
      this.hooks.onOpen?.();
      S_StartSound(null, 'sfx_swtchn');
      return;
    }
    const name = this.saveStrings[this.quickSaveSlot];
    this.startMessage(
      `quicksave over your game named\n\n'${name}'?\n\npress y or n.`,
      (ok) => {
        if (!ok) return;
        this.doSave(this.quickSaveSlot, name);
      },
      true,
    );
  }

  private quickLoad(): void {
    this.readSaveStrings();
    if (this.quickSaveSlot < 0 || !this.slotOccupied[this.quickSaveSlot]) {
      S_StartSound(null, 'sfx_oof');
      this.startMessage(QSAVESPOT_MSG, null, false);
      return;
    }
    const slot = this.quickSaveSlot;
    const name = this.saveStrings[slot];
    this.startMessage(
      `do you want to quickload the game named\n\n'${name}'?\n\npress y or n.`,
      (ok) => {
        if (!ok) return;
        this.loadSelect(slot);
      },
      true,
    );
  }

  private saveSelect(slot: number): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startMessage(SAVEDEAD_MSG, null, false);
      return;
    }
    this.saveStringEnter = true;
    this.saveSlot = slot;
    this.saveOldString = this.saveStrings[slot];
    if (!this.slotOccupied[slot]) this.saveStrings[slot] = '';
    S_StartSound(null, 'sfx_pistol');
  }

  private doSave(slot: number, description: string): void {
    const ok = this.hooks.saveGame ? this.hooks.saveGame(slot, description) : false;
    if (!ok) {
      this.saveStrings[slot] = this.saveOldString || EMPTY_SLOT_TEXT;
      S_StartSound(null, 'sfx_oof');
      this.startMessage(SAVE_FAIL_MSG, null, false);
      return;
    }
    this.saveStrings[slot] = description;
    this.slotOccupied[slot] = true;
    this.saveDef.lastOn = slot;
    if (this.quickSaveSlot === -2) this.quickSaveSlot = slot;
    S_StartSound(null, 'sfx_pistol');
    this.close();
  }

  private loadSelect(slot: number): void {
    if (!this.slotOccupied[slot]) {
      S_StartSound(null, 'sfx_oof');
      return;
    }
    const ok = this.hooks.loadGame ? this.hooks.loadGame(slot) : false;
    if (!ok) {
      this.readSaveStrings();
      S_StartSound(null, 'sfx_oof');
      this.startMessage(LOAD_FAIL_MSG, null, false);
      return;
    }
    this.loadDef.lastOn = slot;
    S_StartSound(null, 'sfx_pistol');
    this.close();
  }

  /** Open the top-level menu (Esc from gameplay, or the title screen). */
  open(): void {
    this.saveStringEnter = false;
    this._messageText = null;
    this.messageHandler = null;
    this.stack = [this.mainDef];
    this.itemOn = this.mainDef.lastOn;
    this.setActive(true);
    this.hooks.onOpen?.();
    S_StartSound(null, 'sfx_swtchn');
  }

  close(): void {
    if (this.stack.length) this.current.lastOn = this.itemOn;
    this.saveStringEnter = false;
    this._messageText = null;
    this.messageHandler = null;
    this.stack = [];
    if (this.quickSaveSlot === -2) this.quickSaveSlot = -1;
    this.setActive(false);
  }

  private get current(): MenuDef { return this.stack[this.stack.length - 1]; }

  private push(def: MenuDef, startItem?: number): void {
    if (this.stack.length) this.current.lastOn = this.itemOn;
    this.stack.push(def);
    this.itemOn = startItem ?? def.lastOn;
    S_StartSound(null, 'sfx_pistol');
  }

  private pop(): void {
    S_StartSound(null, 'sfx_swtchx');
    if (this.stack.length > 1) {
      const popped = this.stack.pop()!;
      popped.lastOn = this.itemOn;
      if (popped === this.saveDef && this.quickSaveSlot === -2) this.quickSaveSlot = -1;
      this.itemOn = this.current.lastOn;
    } else {
      this.close();
    }
  }

  private choose(skill: number): void {
    if (skill === SK_NIGHTMARE) {
      // m_menu.c M_ChooseSkill / M_VerifyNightmare: require explicit Y confirmation.
      this.startMessage(
        NIGHTMARE_PROMPT,
        (ok) => {
          this.close();
          if (ok) this.hooks.newGame(SK_NIGHTMARE);
        },
        true,
      );
      S_StartSound(null, 'sfx_pistol');
      return;
    }
    this.close();
    this.hooks.newGame(skill);
  }

  /** Advance the blinking skull. Call once per frame. */
  tick(): void {
    if (!this.active) return;
    if (++this.skullTic >= 8) { this.skullTic = 0; this.whichSkull ^= 1; }
  }

  /**
   * Handle a keydown event. Returns true if the key was consumed so gameplay,
   * weapon keys, cheats, and automap never observe menu/typing keypresses.
   */
  key(code: string, keyStr?: string, patchOf?: Map<string, IndexedImage>): boolean {
    // 1. Typing a save slot name captures EVERY key (never leaks to gameplay).
    if (this.saveStringEnter) {
      if (code === 'Escape') {
        this.saveStrings[this.saveSlot] = this.saveOldString;
        this.saveStringEnter = false;
        S_StartSound(null, 'sfx_swtchx');
        return true;
      }
      if (code === 'Enter' || code === 'NumpadEnter') {
        this.saveStringEnter = false;
        const desc = this.saveStrings[this.saveSlot];
        if (desc.trim().length > 0) {
          this.doSave(this.saveSlot, desc);
        } else {
          this.saveStrings[this.saveSlot] = this.saveOldString;
          S_StartSound(null, 'sfx_swtchx');
        }
        return true;
      }
      if (code === 'Backspace') {
        const cur = this.saveStrings[this.saveSlot];
        if (cur.length > 0) this.saveStrings[this.saveSlot] = cur.slice(0, -1);
        return true;
      }
      const ch = keyStr && keyStr.length === 1 ? keyStr.toUpperCase() : '';
      if (ch) {
        const cc = ch.charCodeAt(0);
        if (cc === 32 || (cc >= 33 && cc <= 95)) {
          const cur = this.saveStrings[this.saveSlot];
          if (cur.length < SAVE_DESC_MAX && textWidth(patchOf, cur + ch) <= SAVE_BOX_MAX_WIDTH) {
            this.saveStrings[this.saveSlot] = cur + ch;
          }
        }
      }
      return true;
    }

    // 2. Centered modal messages (SAVEDEAD, Nightmare!, quicksave/quickload Y/N, etc.).
    if (this._messageText !== null) {
      if (MODIFIER_CODES.has(code)) return true;
      const lower = (keyStr ?? '').toLowerCase();
      if (this.messageNeedsInput) {
        if (code === 'KeyY' || lower === 'y') {
          const handler = this.messageHandler;
          this._messageText = null;
          this.messageHandler = null;
          this.setActive(this.messageLastMenuActive);
          if (!this.active) this.stack = [];
          S_StartSound(null, 'sfx_pistol');
          handler?.(true);
        } else if (code === 'KeyN' || lower === 'n' || code === 'Escape') {
          const handler = this.messageHandler;
          this._messageText = null;
          this.messageHandler = null;
          this.setActive(this.messageLastMenuActive);
          if (!this.active) this.stack = [];
          S_StartSound(null, 'sfx_swtchx');
          handler?.(false);
        }
        return true;
      }
      // "press a key" informational message: dismiss on any non-modifier key.
      const handler = this.messageHandler;
      this._messageText = null;
      this.messageHandler = null;
      this.setActive(this.messageLastMenuActive);
      if (!this.active) this.stack = [];
      S_StartSound(null, 'sfx_swtchx');
      handler?.(true);
      return true;
    }

    // 3. Original DOOM function-key shortcuts (work both in-game and in menu).
    switch (code) {
      case 'F2': this.openSaveMenuFromHotkey(); return true;
      case 'F3': this.openLoadMenuFromHotkey(); return true;
      case 'F6': this.quickSave(); return true;
      case 'F9': this.quickLoad(); return true;
    }

    if (!this.active) {
      if (code === 'Escape') { this.open(); return true; }
      return false;
    }
    const items = this.current.items;
    const it = items[this.itemOn];
    switch (code) {
      case 'ArrowDown':
        this.itemOn = (this.itemOn + 1) % items.length;
        this.current.lastOn = this.itemOn;
        S_StartSound(null, 'sfx_pstop');
        return true;
      case 'ArrowUp':
        this.itemOn = (this.itemOn + items.length - 1) % items.length;
        this.current.lastOn = this.itemOn;
        S_StartSound(null, 'sfx_pstop');
        return true;
      case 'ArrowLeft':
        if (it.slider) { it.slider.move(-1); S_StartSound(null, 'sfx_stnmov'); }
        return true;
      case 'ArrowRight':
        if (it.slider) { it.slider.move(1); S_StartSound(null, 'sfx_stnmov'); }
        return true;
      case 'Enter':
      case 'NumpadEnter':
      case 'Space':
        it.action?.(this);
        return true;
      case 'Escape':
      case 'Backspace':
        this.pop();
        return true;
      default:
        // Consume all other keys while a menu is open so movement, weapon keys,
        // automap, or cheats never fire behind the menu.
        return true;
    }
  }

  /** y of each item's label line, leaving a blank line under every slider. */
  private itemYs(m: MenuDef): number[] {
    const ys: number[] = [];
    let y = m.y;
    for (const it of m.items) { ys.push(y); y += LINEHEIGHT; if (it.slider) y += LINEHEIGHT; }
    return ys;
  }

  private drawThermo(quads: Quad[], x: number, y: number, width: number, value: number): void {
    quads.push({ name: 'M_THERML', x, y });
    for (let i = 0; i < width; i++) quads.push({ name: 'M_THERMM', x: x + 8 + i * 8, y });
    quads.push({ name: 'M_THERMR', x: x + 8 + width * 8, y });
    quads.push({ name: 'M_THERMO', x: x + 8 + clamp(value, 0, width - 1) * 8, y });
  }

  /** m_menu.c M_DrawSaveLoadBorder: 24-cell framed text box for a save slot. */
  private drawSaveLoadBorder(quads: Quad[], x: number, y: number): void {
    quads.push({ name: 'M_LSLEFT', x: x - 8, y: y + 7 });
    for (let i = 0; i < 24; i++) quads.push({ name: 'M_LSCNTR', x: x + i * 8, y: y + 7 });
    quads.push({ name: 'M_LSRGHT', x: x + 24 * 8, y: y + 7 });
  }

  /** Build the menu (or centered modal prompt) as HUD quads. Empty when inactive. */
  build(patchOf?: Map<string, IndexedImage>): Quad[] {
    if (!this.active) return [];
    const quads: Quad[] = [];

    if (this._messageText !== null) {
      if (patchOf) {
        const lines = this._messageText.split('\n');
        const lineH = (patchOf.get('STCFN033')?.height ?? 7) + 2;
        let y = Math.floor(100 - (lines.length * lineH) / 2);
        for (const line of lines) {
          if (line.length > 0) {
            const x = Math.floor(160 - textWidth(patchOf, line) / 2);
            quads.push(...drawText(patchOf, line, x, y));
          }
          y += lineH;
        }
      }
      return quads;
    }

    if (this.stack.length === 0) return [];
    const m = this.current;

    if (m.title) quads.push({ name: m.title.lump, x: m.title.x, y: m.title.y });
    if (m.subTitle) quads.push({ name: m.subTitle.lump, x: m.subTitle.x, y: m.subTitle.y });

    const ys = this.itemYs(m);
    if (m.isSaveLoad) {
      for (let i = 0; i < SAVE_SLOTS; i++) {
        this.drawSaveLoadBorder(quads, m.x, ys[i]);
        if (patchOf) {
          const text = this.saveStrings[i];
          quads.push(...drawText(patchOf, text, m.x, ys[i]));
          if (this.saveStringEnter && this.saveSlot === i) {
            const cursorX = m.x + textWidth(patchOf, text);
            quads.push(...drawText(patchOf, '_', cursorX, ys[i]));
          }
        }
      }
    } else {
      for (let i = 0; i < m.items.length; i++) {
        const it = m.items[i];
        if (it.lump) quads.push({ name: it.lump, x: m.x, y: ys[i] });
        if (it.indicator) quads.push({ name: it.indicator(), x: m.x + (it.indicatorX ?? 120), y: ys[i] });
        if (it.slider) this.drawThermo(quads, m.x, ys[i] + LINEHEIGHT, it.slider.width, it.slider.value());
      }
    }

    // The skull sits to the left of the current item, blinking.
    quads.push({
      name: this.whichSkull ? 'M_SKULL2' : 'M_SKULL1',
      x: m.x + SKULLXOFF,
      y: ys[this.itemOn] - 5,
    });

    return quads;
  }
}
