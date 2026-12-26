// The menu system. Ported from linuxdoom-1.10/m_menu.c.
//
// Combines vanilla DOOM menu navigation (Main -> New Game -> Episode Select ->
// Skill with Nightmare! confirmation, Load/Save Game with persistent browser
// slots, Options with End Game / Messages / Detail / Screen Size / Mouse Sens /
// Sound Volume, Read This! HELP1->HELP2, Quit Game Y/N, F1-F11 hotkeys,
// alphaKey, lastOn memory, and mouse hover/click).

import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';
import { drawText, textWidth } from './st_stuff.js';
import { S_StartSound } from './s_sound.js';
import { GAMMA_COUNT, GAMMA_MESSAGES } from './palette.js';
import { DEFAULT_OPTIONS, sanitizeOptions, type DoomOptions } from './options.js';
import { isModifierOnlyKey } from './attract.js';
import { SAVE_SLOTS, SAVE_DESC_MAX } from './p_saveg.js';
import { SK_NIGHTMARE } from './p_local.js';
import {
  MOUSE_SENS_DEFAULT,
  MOUSE_SENS_STEPS,
  clampMouseSens,
  mouseSensitivityLabel,
} from './mouse_controls.js';
import {
  HOLIDAY_BANNER_PATCH_NAME,
  HOLIDAY_BANNER_VIRT_H,
  HOLIDAY_BANNER_VIRT_W,
  HOLIDAY_BANNER_VIRT_X,
  HOLIDAY_BANNER_VIRT_Y,
} from './christmas-greeting.js';

const LINEHEIGHT = 16;
const SKULLXOFF = -32;
const LOAD_X = 80;
const LOAD_Y = 54;
const SAVE_BOX_MAX_WIDTH = 180; // m_menu.c: M_StringWidth(savegamestrings[saveSlot]) < 180

/** d_englsh.h strings. */
export const EMPTY_SLOT_TEXT = 'empty slot';
export const SAVEDEAD_MSG = "you can't save if you aren't playing!\n\npress a key.";
export const QSAVESPOT_MSG = "you haven't picked a quicksave slot yet!\n\npress a key.";
const SAVE_FAIL_MSG = 'could not save game!\nstorage unavailable.\n\npress a key.';
const LOAD_FAIL_MSG = 'could not load saved game!\n\npress a key.';

export const NIGHTMARE_PROMPT =
  "are you sure? this skill level\nisn't even remotely fair.\n\npress y or n.";

/** Vanilla d_englsh.h Doom 1 quit confirmation messages (endmsg[]). */
export const QUIT_MESSAGES: readonly string[] = [
  "please don't leave, there's more\ndemons to toast!",
  "let's beat it -- this is turning\ninto a bloodbath!",
  "i wouldn't leave if i were you.\ndos is much worse.",
  "you're trying to say you like dos\nbetter than me, right?",
  "don't leave yet -- there's a\ndemon around that corner!",
  "ya know, next time you come in here\ni'm gonna toast ya.",
  "go ahead and leave. see if i care.",
  "are you sure you want to\nquit this great game?",
];

/** Vanilla m_menu.c Doom 1 quit sound effects (quitsounds[]). */
export const QUIT_SOUNDS: readonly string[] = [
  'sfx_pldeth', 'sfx_dmpain', 'sfx_popain', 'sfx_slop',
  'sfx_telept', 'sfx_posit1', 'sfx_posit3', 'sfx_sgtatk',
];

export const ENDGAME_PROMPT = 'are you sure you want to end the game?\n\npress y or n.';
export const SHAREWARE_NOTICE =
  'this is the shareware version of doom.\n\n' +
  'you need to order the entire trilogy.\n\n' +
  'press a key.';
export const DOSY_PROMPT = '(press y to quit)';

const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock',
]);

/** Every menu graphic lump — handed to the HUD atlas builder. */
export function menuLumps(): string[] {
  return [
    'M_DOOM', 'M_NEWG', 'M_SKILL',
    'M_EPISOD', 'M_EPI1', 'M_EPI2', 'M_EPI3', 'M_EPI4',
    'M_NGAME', 'M_OPTION', 'M_LOADG', 'M_SAVEG', 'M_RDTHIS', 'M_QUITG',
    'M_LGTTL', 'M_SGTTL', 'M_LSLEFT', 'M_LSCNTR', 'M_LSRGHT',
    'M_ENDGAM', 'M_PAUSE',
    'M_JKILL', 'M_ROUGH', 'M_HURT', 'M_ULTRA', 'M_NMARE',
    'M_SKULL1', 'M_SKULL2',
    'M_OPTTTL', 'M_MESSG', 'M_MSGON', 'M_MSGOFF', 'M_DETAIL', 'M_GDHIGH', 'M_GDLOW',
    'M_SCRNSZ', 'M_MSENS', 'M_SVOL', 'M_SFXVOL', 'M_MUSVOL',
    'M_THERML', 'M_THERMM', 'M_THERMR', 'M_THERMO',
    'HELP1', 'HELP2', 'HELP',
  ];
}

interface MenuTitle {
  lump: string;
  x: number;
  y: number;
}

interface MenuItem {
  lump?: string;
  label?: string;
  text?: string;
  gapBefore?: number;
  alphaKey?: string;
  /** Enter / fire. */
  action?: (menu: Menu) => void;
  isToggle?: boolean;
  /** Left/Right adjust a value drawn as a thermo one line below the label. */
  slider?: {
    value: () => number;
    width: number;
    move: (dir: number) => void;
    set: (v: number) => void;
    /** Optional short STCFN readout drawn to the right of the thermo bar. */
    valueText?: () => string;
  };
  indicator?: () => string;
  indicatorX?: number;
  textValue?: () => string;
  textValueX?: number;
}

interface MenuDef {
  id: string;
  titles?: MenuTitle[];
  x: number;
  y: number;
  items: MenuItem[];
  lastOn: number;
  readLump?: string;
  isSaveLoad?: boolean;
}

interface ModalState {
  text: string;
  needsInput: boolean;
  prevMenuActive: boolean;
  onYes?: () => void;
}

export interface MenuOptionsState {
  sfxVol: number;
  musVol: number;
  screenSize: number;
  mouseSens: number;
  messagesOn: boolean;
  detail: number;
}

export interface MenuHooks {
  newGame: (skill: number, episode?: number) => void;
  onActiveChange?: (active: boolean) => void;
  endGame?: () => void;
  quitGame?: () => void;
  isInGame?: () => boolean;
  hasEpisode?: (episode: number) => boolean;
  hasLump?: (name: string) => boolean;
  setSfxVolume?: (v01: number) => void;
  setMusicVolume?: (v01: number) => void;
  setScreenSize?: (size: number) => void;
  setStatusBar?: (visible: boolean) => void;
  setMessages?: (on: boolean) => void;
  setDetail?: (detail: number) => void;
  setGamma?: (gamma: number) => void;
  /** Mouse sensitivity slider value, 0..20 (default 10 = 1.0X). */
  setMouseSens?: (v: number) => void;
  showMessage?: (msg: string, force?: boolean) => void;
  onOptionsChange?: (opts: DoomOptions) => void;
  random?: () => number;
  canSave?: () => boolean;
  getSaveSlots?: () => (string | null)[];
  saveGame?: (slot: number, description: string) => boolean;
  loadGame?: (slot: number) => boolean;
  onOpen?: () => void;
  /** When true, main menu swaps M_DOOM for the DOOM-styled holiday greeting banner. */
  useHolidayBanner?: () => boolean;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function measureLineWidth(text: string, patchOf?: Map<string, IndexedImage>): number {
  let w = 0;
  for (const ch of text.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c < 33 || c > 95) { w += 4; continue; }
    const img = patchOf?.get(`STCFN${String(c).padStart(3, '0')}`);
    w += img ? img.width : 7;
  }
  return w;
}

function buildModalTextQuads(text: string, patchOf?: Map<string, IndexedImage>): Quad[] {
  const lines = text.split('\n');
  const lineH = (patchOf?.get('STCFN033')?.height ?? 7) + 2;
  const totalH = lines.length * lineH;
  let y = Math.floor(100 - totalH / 2);
  const quads: Quad[] = [];
  for (const line of lines) {
    if (line.length > 0) {
      const x = Math.floor(160 - measureLineWidth(line, patchOf) / 2);
      if (patchOf) {
        quads.push(...drawText(patchOf, line, x, y));
      } else {
        let cx = x;
        for (const ch of line.toUpperCase()) {
          const c = ch.charCodeAt(0);
          if (c < 33 || c > 95) { cx += 4; continue; }
          quads.push({ name: `STCFN${String(c).padStart(3, '0')}`, x: cx, y });
          cx += 7;
        }
      }
    }
    y += lineH;
  }
  return quads;
}

export class Menu {
  active = false;
  private stack: MenuDef[] = [];
  private itemOn = 0;
  private skullTic = 0;
  private whichSkull = 0;
  private chosenEpisode = 1;
  private modal: ModalState | null = null;

  private sfxVol: number;
  private musVol: number;
  private screenSize: number;
  private mouseSens = MOUSE_SENS_DEFAULT;
  private messagesOn: boolean;
  private detail: number;
  private gamma: number;

  // Save/load slot UI state (m_menu.c).
  private saveStrings: string[] = Array.from({ length: SAVE_SLOTS }, () => EMPTY_SLOT_TEXT);
  private slotOccupied: boolean[] = Array.from({ length: SAVE_SLOTS }, () => false);
  private saveStringEnter = false;
  private saveSlot = 0;
  private saveOldString = '';
  private quickSaveSlot = -1;

  private readonly mainDef: MenuDef;
  private readonly episodeDef: MenuDef;
  private readonly skillDef: MenuDef;
  private readonly optionsDef: MenuDef;
  private readonly soundDef: MenuDef;
  private readonly loadDef: MenuDef;
  private readonly saveDef: MenuDef;
  private readonly readDef1: MenuDef;
  private readonly readDef2: MenuDef;

  /** `initialOptions` restores the persisted DoomOptions; `mouseSens` (the
   *  persisted Controls preference, 0..20) seeds the Options slider so the
   *  engine, the menu and the Controls panel agree from the first frame. */
  constructor(private hooks: MenuHooks, initialOptions?: Partial<DoomOptions> & { mouseSens?: number }) {
    const opts = sanitizeOptions({ ...DEFAULT_OPTIONS, ...initialOptions });
    this.sfxVol = opts.sfxVol;
    this.musVol = opts.musVol;
    this.screenSize = opts.screenSize;
    this.messagesOn = opts.messagesOn;
    this.detail = opts.detail;
    this.gamma = opts.gamma;
    const sens = initialOptions?.mouseSens;
    if (typeof sens === 'number' && Number.isFinite(sens)) this.mouseSens = clampMouseSens(sens);

    const hasLump = (name: string): boolean => hooks.hasLump ? hooks.hasLump(name) : true;
    const readLump1 = hasLump('HELP1') ? 'HELP1' : hasLump('HELP') ? 'HELP' : 'CREDIT';
    const readLump2 = readLump1 === 'HELP1' && hasLump('HELP2')
      ? 'HELP2'
      : readLump1 === 'HELP' && hasLump('CREDIT')
        ? 'CREDIT'
        : null;

    this.readDef2 = {
      id: 'read2',
      x: 280, y: 185,
      lastOn: 0,
      readLump: readLump2 ?? 'HELP2',
      items: [{ lump: '', action: () => this.finishReadThis() }],
    };

    this.readDef1 = {
      id: 'read1',
      x: 280, y: 185,
      lastOn: 0,
      readLump: readLump1,
      items: [{
        lump: '',
        action: () => {
          if (readLump2) this.push(this.readDef2);
          else this.finishReadThis();
        },
      }],
    };

    this.skillDef = {
      id: 'skill',
      titles: [
        { lump: 'M_NEWG', x: 96, y: 14 },
        { lump: 'M_SKILL', x: 54, y: 38 },
      ],
      x: 48, y: 63,
      lastOn: 2,
      items: [
        { lump: 'M_JKILL', alphaKey: 'i', action: () => this.chooseSkill(0) },
        { lump: 'M_ROUGH', alphaKey: 'h', action: () => this.chooseSkill(1) },
        { lump: 'M_HURT', alphaKey: 'h', action: () => this.chooseSkill(2) },
        { lump: 'M_ULTRA', alphaKey: 'u', action: () => this.chooseSkill(3) },
        { lump: 'M_NMARE', alphaKey: 'n', action: () => this.chooseSkill(4) },
      ],
    };

    const epItems: MenuItem[] = [
      { lump: 'M_EPI1', alphaKey: 'k', action: () => this.chooseEpisode(1) },
      { lump: 'M_EPI2', alphaKey: 't', action: () => this.chooseEpisode(2) },
      { lump: 'M_EPI3', alphaKey: 'i', action: () => this.chooseEpisode(3) },
    ];
    if (hooks.hasEpisode?.(4)) {
      epItems.push(
        hasLump('M_EPI4')
          ? { lump: 'M_EPI4', alphaKey: 't', action: () => this.chooseEpisode(4) }
          : { label: 'THY FLESH CONSUMED', alphaKey: 't', action: () => this.chooseEpisode(4) },
      );
    }
    this.episodeDef = {
      id: 'episode',
      titles: [{ lump: 'M_EPISOD', x: 54, y: 38 }],
      x: 48, y: 63,
      lastOn: 0,
      items: epItems,
    };

    this.soundDef = {
      id: 'sound',
      titles: [{ lump: 'M_SVOL', x: 60, y: 38 }],
      x: 80, y: 64,
      lastOn: 0,
      items: [
        {
          lump: 'M_SFXVOL', alphaKey: 's',
          slider: {
            value: () => this.sfxVol, width: 16,
            move: (d) => this.setSfx(this.sfxVol + d),
            set: (v) => this.setSfx(v),
          },
        },
        {
          lump: 'M_MUSVOL', alphaKey: 'm',
          slider: {
            value: () => this.musVol, width: 16,
            move: (d) => this.setMus(this.musVol + d),
            set: (v) => this.setMus(v),
          },
        },
      ],
    };

    this.optionsDef = {
      id: 'options',
      titles: [{ lump: 'M_OPTTTL', x: 108, y: 15 }],
      x: 60, y: 37,
      lastOn: 0,
      items: [
        { lump: 'M_ENDGAM', alphaKey: 'e', action: () => this.triggerEndGame(true) },
        {
          lump: 'M_MESSG', alphaKey: 'm',
          indicator: () => (this.messagesOn ? 'M_MSGON' : 'M_MSGOFF'),
          indicatorX: 122,
          isToggle: true,
          action: () => this.toggleMessages(true),
        },
        {
          lump: 'M_DETAIL', alphaKey: 'g',
          indicator: () => (this.detail ? 'M_GDLOW' : 'M_GDHIGH'),
          indicatorX: 178,
          isToggle: true,
          action: () => this.toggleDetail(true),
        },
        {
          lump: 'M_SCRNSZ', alphaKey: 's',
          slider: {
            value: () => this.screenSize, width: 9,
            move: (d) => this.setScreen(this.screenSize + d),
            set: (v) => this.setScreen(v),
          },
        },
        {
          lump: 'M_MSENS', alphaKey: 'm',
          slider: {
            value: () => this.mouseSens, width: MOUSE_SENS_STEPS,
            move: (d) => this.setSens(this.mouseSens + d),
            set: (v) => this.setSens(v),
            valueText: () => mouseSensitivityLabel(this.mouseSens),
          },
        },
        { lump: 'M_SVOL', alphaKey: 's', action: () => this.push(this.soundDef) },
      ],
    };

    this.loadDef = {
      id: 'load',
      titles: [{ lump: 'M_LGTTL', x: 72, y: 28 }],
      x: LOAD_X, y: LOAD_Y,
      lastOn: 0,
      isSaveLoad: true,
      items: Array.from({ length: SAVE_SLOTS }, (_, slot) => ({
        action: () => this.loadSelect(slot),
      })),
    };

    this.saveDef = {
      id: 'save',
      titles: [{ lump: 'M_SGTTL', x: 72, y: 28 }],
      x: LOAD_X, y: LOAD_Y,
      lastOn: 0,
      isSaveLoad: true,
      items: Array.from({ length: SAVE_SLOTS }, (_, slot) => ({
        action: () => this.saveSelect(slot),
      })),
    };

    this.mainDef = {
      id: 'main',
      titles: [{ lump: 'M_DOOM', x: 94, y: 2 }],
      x: 97, y: 64,
      lastOn: 0,
      items: [
        { lump: 'M_NGAME', alphaKey: 'n', action: () => this.push(this.episodeDef) },
        { lump: 'M_OPTION', alphaKey: 'o', action: () => this.push(this.optionsDef) },
        { lump: 'M_LOADG', alphaKey: 'l', action: () => this.openLoadMenu() },
        { lump: 'M_SAVEG', alphaKey: 's', action: () => this.openSaveMenu() },
        { lump: 'M_RDTHIS', alphaKey: 'r', action: () => this.push(this.readDef1) },
        { lump: 'M_QUITG', alphaKey: 'q', action: () => this.triggerQuitGame(true) },
      ],
    };

    // Push the defaults through to the engine so the sliders reflect reality.
    hooks.setSfxVolume?.(this.sfxVol / 15);
    hooks.setMusicVolume?.(this.musVol / 15);
    hooks.setMouseSens?.(this.mouseSens);
    hooks.setScreenSize?.(this.screenSize);
    hooks.setStatusBar?.(this.screenSize < 8);
    hooks.setMessages?.(this.messagesOn);
    hooks.setDetail?.(this.detail);
    hooks.setGamma?.(this.gamma);
  }

  // --- inspection getters (useful for tests & UI) -------------------------

  get modalActive(): boolean { return this.modal !== null; }
  get modalMessage(): string | null { return this.modal?.text ?? null; }
  get modalNeedsInput(): boolean { return this.modal?.needsInput ?? false; }
  get messageText(): string | null { return this.modal?.text ?? null; }
  get currentMenuId(): string | null { return this.active && this.stack.length > 0 ? this.current.id : null; }
  get isReadPage(): boolean { return this.active && this.stack.length > 0 && Boolean(this.current.readLump); }
  get selectedIndex(): number { return this.itemOn; }
  get skullFrame(): number { return this.whichSkull; }

  isTyping(): boolean { return this.saveStringEnter; }
  get activeSaveSlot(): number { return this.saveSlot; }
  get activeSaveString(): string { return this.saveStrings[this.saveSlot] ?? ''; }
  get activeSaveSlotOccupied(): boolean { return Boolean(this.slotOccupied[this.saveSlot]); }
  hasMessage(): boolean { return this.modal !== null; }
  currentMessage(): string | null { return this.modal?.text ?? null; }
  slotLabels(): readonly string[] { return this.saveStrings; }

  /** Commit a save-game description while in save-name entry (used by touch save dialog). */
  commitSaveString(description: string, patchOf?: Map<string, IndexedImage>): boolean {
    if (!this.saveStringEnter) return false;
    let filtered = '';
    for (const ch of description.toUpperCase()) {
      const cc = ch.charCodeAt(0);
      if (cc === 32 || (cc >= 33 && cc <= 95)) {
        if (filtered.length < SAVE_DESC_MAX && textWidth(patchOf, filtered + ch) <= SAVE_BOX_MAX_WIDTH) {
          filtered += ch;
        }
      }
    }
    this.saveStringEnter = false;
    const trimmed = filtered.trim();
    if (trimmed.length > 0) {
      this.saveStrings[this.saveSlot] = trimmed;
      this.doSave(this.saveSlot, trimmed);
      return true;
    }
    this.saveStrings[this.saveSlot] = this.saveOldString;
    S_StartSound(null, 'sfx_swtchx');
    return false;
  }

  /** Cancel save-game name entry without saving (restores previous slot label). */
  cancelSaveString(): void {
    if (!this.saveStringEnter) return;
    this.saveStrings[this.saveSlot] = this.saveOldString;
    this.saveStringEnter = false;
    S_StartSound(null, 'sfx_swtchx');
  }

  /** Mouse sensitivity slider value (0..20). Persisted with the Controls panel
   *  preferences (preferences.ts), not DoomOptions; both UIs share this value. */
  get mouseSensitivity(): number { return this.mouseSens; }

  /** Sync mouse sensitivity from external UI (e.g. top toolbar) without re-triggering hooks.setMouseSens. */
  syncMouseSens(v: number): void {
    this.mouseSens = clampMouseSens(v);
  }

  getOptions(): DoomOptions {
    return {
      sfxVol: this.sfxVol,
      musVol: this.musVol,
      screenSize: this.screenSize,
      messagesOn: this.messagesOn,
      detail: this.detail,
      gamma: this.gamma,
    };
  }

  private notifyOptions(): void {
    this.hooks.onOptionsChange?.(this.getOptions());
  }

  private syncActive(prevActive: boolean): void {
    if (prevActive !== this.active) {
      this.hooks.onActiveChange?.(this.active);
    }
  }

  // --- option setters (clamp, apply, persist) -----------------------------

  private setSfx(v: number): void {
    this.sfxVol = clamp(v, 0, 15);
    this.hooks.setSfxVolume?.(this.sfxVol / 15);
    this.notifyOptions();
  }

  private setMus(v: number): void {
    this.musVol = clamp(v, 0, 15);
    this.hooks.setMusicVolume?.(this.musVol / 15);
    this.notifyOptions();
  }

  private setSens(v: number): void {
    this.mouseSens = clampMouseSens(v);
    this.hooks.setMouseSens?.(this.mouseSens);
  }

  private setScreen(v: number): void {
    this.screenSize = clamp(v, 0, 8);
    this.hooks.setScreenSize?.(this.screenSize);
    this.hooks.setStatusBar?.(this.screenSize < 8);
    this.notifyOptions();
  }

  adjustScreenSize(dir: number): void {
    const prev = this.screenSize;
    this.setScreen(this.screenSize + dir);
    if (this.screenSize !== prev) S_StartSound(null, 'sfx_stnmov');
  }

  private toggleMessages(fromMenu = false): void {
    this.messagesOn = !this.messagesOn;
    this.hooks.setMessages?.(this.messagesOn);
    this.hooks.showMessage?.(this.messagesOn ? 'Messages ON' : 'Messages OFF', true);
    S_StartSound(null, fromMenu ? 'sfx_pistol' : 'sfx_swtchn');
    this.notifyOptions();
  }

  private toggleDetail(fromMenu = false): void {
    this.detail ^= 1;
    this.hooks.setDetail?.(this.detail);
    this.hooks.showMessage?.(this.detail ? 'Low detail' : 'High detail', true);
    S_StartSound(null, fromMenu ? 'sfx_pistol' : 'sfx_swtchn');
    this.notifyOptions();
  }

  cycleGamma(): number {
    this.gamma = (this.gamma + 1) % GAMMA_COUNT;
    this.hooks.setGamma?.(this.gamma);
    this.hooks.showMessage?.(GAMMA_MESSAGES[this.gamma], true);
    this.notifyOptions();
    return this.gamma;
  }

  // --- save / load helpers ------------------------------------------------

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

  private openLoadMenu(): void {
    this.readSaveStrings();
    this.push(this.loadDef);
  }

  private openSaveMenu(): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startModal(SAVEDEAD_MSG, false, this.active);
      return;
    }
    this.readSaveStrings();
    this.push(this.saveDef);
  }

  private openSaveMenuFromHotkey(): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startModal(SAVEDEAD_MSG, false, this.active);
      return;
    }
    this.readSaveStrings();
    const prev = this.active;
    this.active = true;
    this.modal = null;
    this.saveStringEnter = false;
    this.stack = [this.mainDef, this.saveDef];
    this.itemOn = clamp(this.saveDef.lastOn, 0, this.saveDef.items.length - 1);
    this.hooks.onOpen?.();
    S_StartSound(null, 'sfx_swtchn');
    this.syncActive(prev);
  }

  private openLoadMenuFromHotkey(): void {
    this.readSaveStrings();
    const prev = this.active;
    this.active = true;
    this.modal = null;
    this.saveStringEnter = false;
    this.stack = [this.mainDef, this.loadDef];
    this.itemOn = clamp(this.loadDef.lastOn, 0, this.loadDef.items.length - 1);
    this.hooks.onOpen?.();
    S_StartSound(null, 'sfx_swtchn');
    this.syncActive(prev);
  }

  private quickSave(): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startModal(SAVEDEAD_MSG, false, this.active);
      return;
    }
    this.readSaveStrings();
    if (this.quickSaveSlot < 0) {
      const prev = this.active;
      this.active = true;
      this.modal = null;
      this.saveStringEnter = false;
      this.stack = [this.mainDef, this.saveDef];
      this.itemOn = clamp(this.saveDef.lastOn, 0, this.saveDef.items.length - 1);
      this.quickSaveSlot = -2;
      this.hooks.onOpen?.();
      S_StartSound(null, 'sfx_swtchn');
      this.syncActive(prev);
      return;
    }
    const name = this.saveStrings[this.quickSaveSlot];
    this.startModal(
      `quicksave over your game named\n\n'${name}'?\n\npress y or n.`,
      true,
      this.active,
      () => this.doSave(this.quickSaveSlot, name),
    );
  }

  private quickLoad(): void {
    this.readSaveStrings();
    if (this.quickSaveSlot < 0 || !this.slotOccupied[this.quickSaveSlot]) {
      S_StartSound(null, 'sfx_oof');
      this.startModal(QSAVESPOT_MSG, false, this.active);
      return;
    }
    const slot = this.quickSaveSlot;
    const name = this.saveStrings[slot];
    this.startModal(
      `do you want to quickload the game named\n\n'${name}'?\n\npress y or n.`,
      true,
      this.active,
      () => this.loadSelect(slot),
    );
  }

  private saveSelect(slot: number): void {
    if (!this.canSaveNow()) {
      S_StartSound(null, 'sfx_oof');
      this.startModal(SAVEDEAD_MSG, false, this.active);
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
      this.startModal(SAVE_FAIL_MSG, false, this.active);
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
      this.startModal(LOAD_FAIL_MSG, false, this.active);
      return;
    }
    this.loadDef.lastOn = slot;
    S_StartSound(null, 'sfx_pistol');
    this.close();
  }

  // --- menu navigation & modals -------------------------------------------

  open(): void {
    const prev = this.active;
    this.active = true;
    this.saveStringEnter = false;
    this.modal = null;
    this.stack = [this.mainDef];
    this.itemOn = clamp(this.mainDef.lastOn, 0, this.mainDef.items.length - 1);
    this.hooks.onOpen?.();
    S_StartSound(null, 'sfx_swtchn');
    this.syncActive(prev);
  }

  close(): void {
    const prev = this.active;
    if (this.stack.length > 0 && !this.current.readLump) {
      this.current.lastOn = this.itemOn;
    }
    this.active = false;
    this.saveStringEnter = false;
    this.modal = null;
    this.stack = [];
    if (this.quickSaveSlot === -2) this.quickSaveSlot = -1;
    this.syncActive(prev);
  }

  private openDirect(def: MenuDef): void {
    const prev = this.active;
    this.active = true;
    this.saveStringEnter = false;
    this.modal = null;
    this.stack = [def];
    this.itemOn = clamp(def.lastOn, 0, def.items.length - 1);
    this.hooks.onOpen?.();
    S_StartSound(null, 'sfx_swtchn');
    this.syncActive(prev);
  }

  private get current(): MenuDef { return this.stack[this.stack.length - 1]; }

  private push(def: MenuDef): void {
    if (this.stack.length > 0) this.current.lastOn = this.itemOn;
    this.stack.push(def);
    this.itemOn = clamp(def.lastOn, 0, def.items.length - 1);
    S_StartSound(null, 'sfx_pistol');
  }

  private pop(): void {
    S_StartSound(null, 'sfx_swtchx');
    if (this.stack.length > 1) {
      const popped = this.stack.pop()!;
      if (!popped.readLump) popped.lastOn = this.itemOn;
      if (popped === this.saveDef && this.quickSaveSlot === -2) this.quickSaveSlot = -1;
      this.itemOn = clamp(this.current.lastOn, 0, this.current.items.length - 1);
    } else {
      if (this.stack.length === 1) this.current.lastOn = this.itemOn;
      this.close();
    }
  }

  private finishReadThis(): void {
    S_StartSound(null, 'sfx_pistol');
    while (this.stack.length > 0 && this.current.readLump) this.stack.pop();
    if (this.stack.length > 0) {
      this.itemOn = clamp(this.current.lastOn, 0, this.current.items.length - 1);
    } else {
      this.close();
    }
  }

  private startModal(text: string, needsInput: boolean, prevMenuActive: boolean, onYes?: () => void): void {
    const prev = this.active;
    this.active = true;
    this.modal = { text, needsInput, prevMenuActive, onYes };
    this.hooks.onOpen?.();
    this.syncActive(prev);
  }

  private chooseEpisode(ep: number): void {
    const available = this.hooks.hasEpisode ? this.hooks.hasEpisode(ep) : ep === 1;
    if (!available) {
      S_StartSound(null, 'sfx_pistol');
      this.startModal(SHAREWARE_NOTICE, false, true);
      return;
    }
    this.chosenEpisode = ep;
    this.push(this.skillDef);
  }

  private chooseSkill(skill: number): void {
    this.skillDef.lastOn = skill;
    if (skill === SK_NIGHTMARE) {
      S_StartSound(null, 'sfx_pistol');
      this.startModal(NIGHTMARE_PROMPT, true, true, () => {
        this.close();
        this.hooks.newGame(SK_NIGHTMARE, this.chosenEpisode);
      });
      return;
    }
    S_StartSound(null, 'sfx_pistol');
    this.close();
    this.hooks.newGame(skill, this.chosenEpisode);
  }

  private triggerEndGame(fromMenu: boolean): void {
    const inGame = this.hooks.isInGame ? this.hooks.isInGame() : true;
    if (!inGame) {
      S_StartSound(null, 'sfx_oof');
      return;
    }
    S_StartSound(null, fromMenu ? 'sfx_pistol' : 'sfx_swtchn');
    this.startModal(ENDGAME_PROMPT, true, fromMenu, () => {
      S_StartSound(null, 'sfx_swtchx');
      this.close();
      this.hooks.endGame?.();
    });
  }

  private triggerQuitGame(fromMenu: boolean): void {
    const rng = this.hooks.random ?? Math.random;
    const idx = Math.floor(rng() * QUIT_MESSAGES.length) % QUIT_MESSAGES.length;
    const text = `${QUIT_MESSAGES[idx]}\n\n${DOSY_PROMPT}`;
    S_StartSound(null, fromMenu ? 'sfx_pistol' : 'sfx_swtchn');
    this.startModal(text, true, fromMenu, () => {
      const sfxIdx = Math.floor(rng() * QUIT_SOUNDS.length) % QUIT_SOUNDS.length;
      S_StartSound(null, QUIT_SOUNDS[sfxIdx]);
      this.close();
      this.hooks.quitGame?.();
    });
  }

  tick(): void {
    if (!this.active || this.modal) return;
    if (++this.skullTic >= 8) { this.skullTic = 0; this.whichSkull ^= 1; }
  }

  key(code: string, keyChar?: string, patchOf?: Map<string, IndexedImage>): boolean {
    // 1. Typing a save slot name captures EVERY key (never leaks to gameplay/F-keys).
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
      const ch = keyChar && keyChar.length === 1 ? keyChar.toUpperCase() : '';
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

    // 2. Active modal dialog (Y/N confirmation or press-any-key notice).
    if (this.modal) {
      const m = this.modal;
      if (m.needsInput) {
        const ch = (keyChar ?? '').toLowerCase();
        if (code === 'KeyY' || ch === 'y') {
          this.modal = null;
          m.onYes?.();
          if (this.active && !m.prevMenuActive) this.close();
          return true;
        }
        if (code === 'KeyN' || ch === 'n' || code === 'Escape') {
          this.modal = null;
          S_StartSound(null, 'sfx_swtchx');
          if (!m.prevMenuActive) this.close();
          return true;
        }
        return true;
      } else {
        if (isModifierOnlyKey(code) || MODIFIER_CODES.has(code)) return true;
        this.modal = null;
        S_StartSound(null, 'sfx_swtchx');
        if (!m.prevMenuActive) this.close();
        return true;
      }
    }

    // 3. Save/Load hotkeys (F2/F3/F6/F9) — work both in-game and in menu.
    switch (code) {
      case 'F2': this.openSaveMenuFromHotkey(); return true;
      case 'F3': this.openLoadMenuFromHotkey(); return true;
      case 'F6': this.quickSave(); return true;
      case 'F9': this.quickLoad(); return true;
    }

    // 4. Menu closed: check F-keys (F1/F4/F5/F7/F8/F10/F11) and Escape.
    if (!this.active) {
      switch (code) {
        case 'Escape': this.open(); return true;
        case 'F1': this.openDirect(this.readDef1); return true;
        case 'F4': this.openDirect(this.soundDef); return true;
        case 'F5': this.toggleDetail(false); return true;
        case 'F7': this.triggerEndGame(false); return true;
        case 'F8': this.toggleMessages(false); return true;
        case 'F10': this.triggerQuitGame(false); return true;
        case 'F11': this.cycleGamma(); return true;
        default: return false;
      }
    }

    // 5. Menu open: F11 still adjusts gamma immediately.
    if (code === 'F11') { this.cycleGamma(); return true; }

    // 6. Read This! full-screen pages (HELP1 -> HELP2 -> return).
    if (this.current.readLump) {
      switch (code) {
        case 'Enter':
        case 'NumpadEnter':
        case 'Space':
          this.current.items[0].action?.(this);
          return true;
        case 'Escape':
        case 'Backspace':
          this.pop();
          return true;
        default:
          return true;
      }
    }

    // 7. Normal menu navigation.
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
        else if (it.isToggle && it.action) { it.action(this); S_StartSound(null, 'sfx_stnmov'); }
        return true;
      case 'ArrowRight':
        if (it.slider) { it.slider.move(1); S_StartSound(null, 'sfx_stnmov'); }
        else if (it.isToggle && it.action) { it.action(this); S_StartSound(null, 'sfx_stnmov'); }
        return true;
      case 'Enter':
      case 'NumpadEnter':
      case 'Space':
        if (it.action) {
          it.action(this);
          if (it.isToggle) S_StartSound(null, 'sfx_pistol');
        } else if (it.slider) {
          it.slider.move(1);
          S_StartSound(null, 'sfx_stnmov');
        }
        return true;
      case 'Escape':
      case 'Backspace':
        this.pop();
        return true;
      default: {
        const ch = (keyChar && keyChar.length === 1)
          ? keyChar.toLowerCase()
          : (code.startsWith('Key') && code.length === 4 ? code[3].toLowerCase() : '');
        if (ch >= 'a' && ch <= 'z') {
          for (let step = 1; step <= items.length; step++) {
            const idx = (this.itemOn + step) % items.length;
            if (items[idx].alphaKey === ch) {
              if (idx !== this.itemOn) {
                this.itemOn = idx;
                this.current.lastOn = idx;
                S_StartSound(null, 'sfx_pstop');
              }
              break;
            }
          }
        }
        return true;
      }
    }
  }

  // --- mouse hover & click navigation (320x200 virtual HUD coords) --------

  private hitTest(
    vx: number,
    vy: number,
    patchOf?: Map<string, IndexedImage>,
  ): { index: number; onSlider: boolean; sliderNotch: number } | null {
    if (!this.active || this.modal || this.stack.length === 0 || this.current.readLump || this.saveStringEnter) return null;
    const m = this.current;
    const ys = this.itemYs(m);

    for (let i = 0; i < m.items.length; i++) {
      const it = m.items[i];
      const y = ys[i];

      if (it.slider) {
        const sy = y + LINEHEIGHT;
        const left = m.x;
        const right = m.x + 16 + it.slider.width * 8;
        if (vy >= sy - 1 && vy < sy + LINEHEIGHT && vx >= left && vx <= right) {
          let notch: number;
          if (vx < m.x + 8) notch = it.slider.value() - 1;
          else if (vx >= m.x + 8 + it.slider.width * 8) notch = it.slider.value() + 1;
          else notch = clamp(Math.floor((vx - (m.x + 8)) / 8), 0, it.slider.width - 1);
          return { index: i, onSlider: true, sliderNotch: notch };
        }
      }

      const labelW = it.lump ? (patchOf?.get(it.lump)?.width ?? 140) : 160;
      let right = m.x + labelW;
      if (it.indicator) {
        const indW = patchOf?.get(it.indicator())?.width ?? 40;
        right = Math.max(right, m.x + (it.indicatorX ?? 120) + indW);
      }
      if (it.slider) {
        right = Math.max(right, m.x + 16 + it.slider.width * 8);
      }
      if (vy >= y - 1 && vy < y + LINEHEIGHT && vx >= m.x - 16 && vx <= right + 8) {
        return { index: i, onSlider: false, sliderNotch: 0 };
      }
    }
    return null;
  }

  pointerMove(vx: number, vy: number, patchOf?: Map<string, IndexedImage>): boolean {
    if (!this.active) return false;
    const hit = this.hitTest(vx, vy, patchOf);
    if (hit && hit.index !== this.itemOn) {
      this.itemOn = hit.index;
      this.current.lastOn = hit.index;
      S_StartSound(null, 'sfx_pstop');
    }
    return true;
  }

  pointerDown(vx: number, vy: number, button: number, patchOf?: Map<string, IndexedImage>): boolean {
    if (!this.active) return false;

    if (this.modal) {
      const m = this.modal;
      if (!m.needsInput || button === 2) {
        this.modal = null;
        S_StartSound(null, 'sfx_swtchx');
        if (!m.prevMenuActive) this.close();
      }
      return true;
    }

    if (this.current.readLump) {
      if (button === 2) this.pop();
      else if (button === 0) this.current.items[0].action?.(this);
      return true;
    }

    if (button === 2) {
      this.pop();
      return true;
    }
    if (button !== 0) return true;

    const hit = this.hitTest(vx, vy, patchOf);
    if (!hit) return true;

    this.itemOn = hit.index;
    this.current.lastOn = hit.index;
    const it = this.current.items[hit.index];
    if (hit.onSlider && it.slider) {
      it.slider.set(hit.sliderNotch);
      S_StartSound(null, 'sfx_stnmov');
    } else if (it.action) {
      it.action(this);
    }
    return true;
  }

  /** Smoothly scrub the currently focused slider while dragging on touch/pointer. */
  pointerDrag(vx: number, vy: number, patchOf?: Map<string, IndexedImage>): boolean {
    if (!this.active || this.modal || this.stack.length === 0 || this.current.readLump || this.saveStringEnter) {
      return false;
    }
    const hit = this.hitTest(vx, vy, patchOf);
    if (!hit || !hit.onSlider) return false;
    const it = this.current.items[hit.index];
    if (!it?.slider) return false;
    this.itemOn = hit.index;
    this.current.lastOn = hit.index;
    const prev = it.slider.value();
    it.slider.set(hit.sliderNotch);
    if (it.slider.value() !== prev) S_StartSound(null, 'sfx_stnmov');
    return true;
  }

  /** y of each item's label line, leaving a blank line under every slider. */
  private itemYs(m: MenuDef): number[] {
    const ys: number[] = [];
    let y = m.y;
    for (const it of m.items) {
      if (it.gapBefore) y += it.gapBefore;
      ys.push(y);
      y += LINEHEIGHT;
      if (it.slider) y += LINEHEIGHT;
    }
    return ys;
  }

  private drawThermo(quads: Quad[], x: number, y: number, width: number, value: number): void {
    quads.push({ name: 'M_THERML', x, y });
    for (let i = 0; i < width; i++) quads.push({ name: 'M_THERMM', x: x + 8 + i * 8, y });
    quads.push({ name: 'M_THERMR', x: x + 8 + width * 8, y });
    quads.push({ name: 'M_THERMO', x: x + 8 + clamp(value, 0, width - 1) * 8, y });
  }

  private drawSaveLoadBorder(quads: Quad[], x: number, y: number): void {
    quads.push({ name: 'M_LSLEFT', x: x - 8, y: y + 7 });
    for (let i = 0; i < 24; i++) quads.push({ name: 'M_LSCNTR', x: x + i * 8, y: y + 7 });
    quads.push({ name: 'M_LSRGHT', x: x + 24 * 8, y: y + 7 });
  }

  build(patchOf?: Map<string, IndexedImage>): Quad[] {
    if (!this.active) return [];

    if (this.modal) {
      return buildModalTextQuads(this.modal.text, patchOf);
    }

    if (this.stack.length === 0) return [];
    const m = this.current;
    if (m.readLump) {
      return [{ name: m.readLump, x: 0, y: 0 }];
    }

    const quads: Quad[] = [];
    if (m.titles) {
      for (const t of m.titles) {
        if (!import.meta.LITE && t.lump === 'M_DOOM' && this.hooks.useHolidayBanner?.()) {
          quads.push({
            name: HOLIDAY_BANNER_PATCH_NAME,
            x: HOLIDAY_BANNER_VIRT_X,
            y: HOLIDAY_BANNER_VIRT_Y,
            w: HOLIDAY_BANNER_VIRT_W,
            h: HOLIDAY_BANNER_VIRT_H,
          });
        } else {
          quads.push({ name: t.lump, x: t.x, y: t.y });
        }
      }
    }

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
        const txt = it.label ?? it.text;
        if (it.lump) {
          quads.push({ name: it.lump, x: m.x, y: ys[i] });
        } else if (txt && patchOf) {
          quads.push(...drawText(patchOf, txt, m.x, ys[i]));
        }
        if (it.indicator) quads.push({ name: it.indicator(), x: m.x + (it.indicatorX ?? 120), y: ys[i] });
        if (it.textValue && patchOf) {
          quads.push(...drawText(patchOf, it.textValue(), m.x + (it.textValueX ?? 180), ys[i]));
        }
        if (it.slider) {
          const sy = ys[i] + LINEHEIGHT;
          this.drawThermo(quads, m.x, sy, it.slider.width, it.slider.value());
          if (it.slider.valueText && patchOf) {
            quads.push(...drawText(patchOf, it.slider.valueText(), m.x + 8 + it.slider.width * 8 + 10, sy + 3));
          }
        }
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
