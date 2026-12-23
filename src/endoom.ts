// Authentic DOS 80x25 VGA ENDOOM exit screen decoder and browser overlay.
// ENDOOM is 4000 bytes: 25 rows x 80 columns of (CP437 char byte, VGA attr byte).

// Standard 16-color VGA text-mode palette.
export const VGA_PALETTE: readonly string[] = [
  '#000000', '#0000aa', '#00aa00', '#00aaaa',
  '#aa0000', '#aa00aa', '#aa5500', '#aaaaaa',
  '#555555', '#5555ff', '#55ff55', '#55ffff',
  '#ff5555', '#ff55ff', '#ffff55', '#ffffff',
];

// Full CP437 -> Unicode mapping (256 entries).
const CP437 =
  ' ☺☻♥♦♣♠•◘○◙♂♀♪♫☼' +
  '►◄↕‼¶§▬↨↑↓→←∟↔▲▼' +
  ' !"#$%&\'()*+,-./' +
  '0123456789:;<=>?' +
  '@ABCDEFGHIJKLMNO' +
  'PQRSTUVWXYZ[\\]^_' +
  '`abcdefghijklmno' +
  'pqrstuvwxyz{|}~⌂' +
  'ÇüéâäàåçêëèïîìÄÅ' +
  'ÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»' +
  '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧' +
  '╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩' +
  '≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

export interface EndoomCell {
  ch: string;
  fg: string;
  bg: string;
  blink: boolean;
}

export const ENDOOM_COLS = 80;
export const ENDOOM_ROWS = 25;

/** Decode a 4000-byte ENDOOM lump into 25 rows of 80 VGA character cells. */
export function decodeEndoom(lump: Uint8Array): EndoomCell[][] {
  const rows: EndoomCell[][] = [];
  for (let r = 0; r < ENDOOM_ROWS; r++) {
    const row: EndoomCell[] = [];
    for (let c = 0; c < ENDOOM_COLS; c++) {
      const o = (r * ENDOOM_COLS + c) * 2;
      const code = o < lump.length ? lump[o] : 32;
      const attr = o + 1 < lump.length ? lump[o + 1] : 0x07;
      row.push({
        ch: CP437[code] ?? ' ',
        fg: VGA_PALETTE[attr & 0x0f],
        bg: VGA_PALETTE[(attr >> 4) & 0x07],
        blink: (attr & 0x80) !== 0,
      });
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Display the ENDOOM screen as a clean full-screen overlay. Pressing any key
 * or clicking dismisses it and calls `onDismiss`. Returns a cleanup function.
 */
export function showEndoomOverlay(lump: Uint8Array, onDismiss: () => void): () => void {
  const existing = document.getElementById('endoom-overlay');
  existing?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'endoom-overlay';
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:1000;background:#000;display:flex;flex-direction:column;' +
    'align-items:center;justify-content:center;padding:16px;box-sizing:border-box;cursor:pointer;user-select:none;';

  const screen = document.createElement('pre');
  screen.style.cssText =
    'margin:0;padding:8px 10px;background:#000;font:bold min(1.5vw,16px)/1.0 "Courier New",Courier,monospace;' +
    'letter-spacing:0;border:1px solid #333;box-shadow:0 0 24px rgba(0,0,0,0.9);';

  const rows = decodeEndoom(lump);
  for (let r = 0; r < rows.length; r++) {
    const rowEl = document.createElement('div');
    const row = rows[r];
    let c = 0;
    while (c < row.length) {
      const { fg, bg } = row[c];
      let text = row[c].ch;
      let j = c + 1;
      while (j < row.length && row[j].fg === fg && row[j].bg === bg) {
        text += row[j].ch;
        j++;
      }
      const span = document.createElement('span');
      span.style.color = fg;
      span.style.backgroundColor = bg;
      span.textContent = text;
      rowEl.appendChild(span);
      c = j;
    }
    screen.appendChild(rowEl);
  }

  const hint = document.createElement('div');
  hint.style.cssText =
    'margin-top:14px;color:#aaa;font:13px/1.4 monospace;letter-spacing:0.04em;';
  hint.textContent = 'Press any key or tap to return to DOOM';

  overlay.appendChild(screen);
  overlay.appendChild(hint);
  document.body.appendChild(overlay);

  let dismissed = false;
  const dismiss = (): void => {
    if (dismissed) return;
    dismissed = true;
    removeEventListener('keydown', onKey, true);
    overlay.remove();
    onDismiss();
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.code === 'F12' || e.metaKey || (e.ctrlKey && e.key.length === 1)) return;
    if (
      e.code === 'ShiftLeft' || e.code === 'ShiftRight' ||
      e.code === 'ControlLeft' || e.code === 'ControlRight' ||
      e.code === 'AltLeft' || e.code === 'AltRight' ||
      e.code === 'MetaLeft' || e.code === 'MetaRight'
    ) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    dismiss();
  };

  const onPointer = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  };
  overlay.addEventListener('pointerdown', onPointer);
  overlay.addEventListener('mousedown', onPointer);
  addEventListener('keydown', onKey, true);

  return () => {
    if (!dismissed) {
      dismissed = true;
      removeEventListener('keydown', onKey, true);
      overlay.remove();
    }
  };
}
