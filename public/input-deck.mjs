/**
 * Input deck — the keys a phone or tablet keyboard does not have, and the
 * layout that keeps the terminal on screen while a person types.
 *
 * Self-contained on purpose: a page hands over callbacks (send bytes, focus,
 * read text) and a mount point. Nothing here knows which page it is in, so the
 * same file serves the terminal page, the pane workspace and any other host
 * of the same engine.
 *
 * Three parts:
 *   1. Pure encoders (encodeKey, applyModifiers): what bytes a key means.
 *   2. trackViewport: where the visible screen is once a keyboard covers part
 *      of it, published as CSS variables and body classes.
 *   3. createInputDeck: the on-screen keys, paste, copy, and custom keys.
 */

const ESC = '\x1b';
const CSI = `${ESC}[`;
const SS3 = `${ESC}O`;

// ─── 1. Encoders ────────────────────────────────────────────────────────────

/** xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4). */
export function modifierParam(mods = {}) {
  return 1 + (mods.shift ? 1 : 0) + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
}

const CURSOR_FINAL = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F' };
const FN_FINAL = { f1: 'P', f2: 'Q', f3: 'R', f4: 'S' };
const TILDE_CODE = {
  ins: 2, del: 3, pgup: 5, pgdn: 6,
  f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24
};

/**
 * Bytes for a named key, as xterm sends them.
 * @param {string} name   esc, tab, enter, backspace, space, an arrow, home,
 *                        end, pgup, pgdn, ins, del, f1..f12
 * @param {{ctrl?:boolean, alt?:boolean, shift?:boolean}} mods
 * @param {{applicationCursor?:boolean}} modes  terminal modes that change the
 *                        unmodified cursor keys (vim, less and friends set it)
 */
export function encodeKey(name, mods = {}, modes = {}) {
  const param = modifierParam(mods);
  const modified = param > 1;
  if (name in CURSOR_FINAL) {
    if (modified) return `${CSI}1;${param}${CURSOR_FINAL[name]}`;
    return (modes.applicationCursor ? SS3 : CSI) + CURSOR_FINAL[name];
  }
  if (name in FN_FINAL) {
    return modified ? `${CSI}1;${param}${FN_FINAL[name]}` : SS3 + FN_FINAL[name];
  }
  if (name in TILDE_CODE) {
    return modified ? `${CSI}${TILDE_CODE[name]};${param}~` : `${CSI}${TILDE_CODE[name]}~`;
  }
  const altPrefix = mods.alt ? ESC : '';
  switch (name) {
    case 'esc': return altPrefix + ESC;
    case 'tab': return mods.shift ? `${CSI}Z` : `${altPrefix}\t`;
    case 'enter': return `${altPrefix}\r`;
    case 'backspace': return altPrefix + (mods.ctrl ? '\x08' : '\x7f');
    case 'space': return altPrefix + (mods.ctrl ? '\x00' : ' ');
    default: return '';
  }
}

/** The control character Ctrl makes of one typed character, or null. */
export function controlCode(ch) {
  if (typeof ch !== 'string' || ch.length !== 1) return null;
  const code = ch.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) return String.fromCharCode(code - 0x60); // a-z
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code - 0x40); // @ A-Z [ \ ] ^ _
  if (ch === ' ' || ch === '2') return '\x00';
  if (ch >= '3' && ch <= '7') return String.fromCharCode(0x1b + (code - 0x33));
  if (ch === '8' || ch === '?') return '\x7f';
  if (ch === '/') return '\x1f';
  return null;
}

/**
 * Apply held modifiers to text that came from a keyboard. Only a single
 * character is ever changed: a paste or a dictated phrase passes untouched.
 */
export function applyModifiers(text, mods = {}) {
  if (typeof text !== 'string' || !text) return text;
  const chars = Array.from(text);
  if (chars.length !== 1) return text;
  let out = chars[0];
  if (mods.shift) {
    const upper = out.toUpperCase();
    if (Array.from(upper).length === 1) out = upper;
  }
  if (mods.ctrl) {
    const control = controlCode(out);
    if (control !== null) out = control;
  }
  if (mods.alt) out = ESC + out;
  return out;
}

const CURSOR_NAME = Object.fromEntries(Object.entries(CURSOR_FINAL).map(([name, final]) => [final, name]));
const FN_NAME = Object.fromEntries(Object.entries(FN_FINAL).map(([name, final]) => [final, name]));
const TILDE_NAME = Object.fromEntries(Object.entries(TILDE_CODE).map(([name, code]) => [String(code), name]));
const SINGLE_NAME = { '\t': 'tab', '\r': 'enter', '\x7f': 'backspace', [ESC]: 'esc' };
const NO_MODS = Object.freeze({ ctrl: false, alt: false, shift: false });

/** The modifiers in an xterm modifier parameter (2 to 8), or null. */
function modsFromParam(text) {
  const param = Number(text);
  if (!Number.isInteger(param) || param < 2 || param > 8) return null;
  const bits = param - 1;
  return { ctrl: Boolean(bits & 4), alt: Boolean(bits & 2), shift: Boolean(bits & 1) };
}

/**
 * The key behind bytes a keyboard sent: its name and the modifiers already in
 * them, or null when the bytes are not exactly one key. A hardware keyboard's
 * arrow reaches a terminal as an escape sequence, not as a character, so this
 * is how a held modifier finds it. Only whole, known sequences count: a paste,
 * a dictated phrase and the terminal's own reports are not keys. A modified
 * F1 to F4 is left alone on purpose: Ctrl+F3 and a cursor position report are
 * the same bytes.
 * @returns {{name:string, mods:{ctrl:boolean, alt:boolean, shift:boolean}}|null}
 */
export function decodeKey(data) {
  if (typeof data !== 'string' || !data) return null;
  if (data in SINGLE_NAME) return { name: SINGLE_NAME[data], mods: { ...NO_MODS } };
  if (data === `${CSI}Z`) return { name: 'tab', mods: { ...NO_MODS, shift: true } };
  let match = /^\x1b[[O]([A-DHF])$/.exec(data);
  if (match) return { name: CURSOR_NAME[match[1]], mods: { ...NO_MODS } };
  match = /^\x1bO([P-S])$/.exec(data);
  if (match) return { name: FN_NAME[match[1]], mods: { ...NO_MODS } };
  match = /^\x1b\[1;(\d)([A-DHF])$/.exec(data);
  if (match) {
    const mods = modsFromParam(match[1]);
    return mods ? { name: CURSOR_NAME[match[2]], mods } : null;
  }
  match = /^\x1b\[(\d{1,2})(?:;(\d))?~$/.exec(data);
  if (match && match[1] in TILDE_NAME) {
    const mods = match[2] === undefined ? { ...NO_MODS } : modsFromParam(match[2]);
    return mods ? { name: TILDE_NAME[match[1]], mods } : null;
  }
  return null;
}

/**
 * What held modifiers make of input that came from a keyboard. One typed
 * character is changed by applyModifiers. A key (an arrow, Tab, Backspace,
 * Home, F5 and so on) is encoded again with the held modifiers added to its
 * own, exactly as the same key on the deck would be. Anything else passes
 * untouched and uses nothing: `used` says whether a key took the modifiers,
 * so a one-shot modifier is spent by that key and not by a later one.
 * @returns {{data:string, used:boolean}}
 */
export function modifyTyped(data, mods = {}, modes = {}) {
  if (typeof data !== 'string' || !data) return { data, used: false };
  const key = decodeKey(data);
  if (key) {
    const merged = {
      ctrl: Boolean(key.mods.ctrl || mods.ctrl),
      alt: Boolean(key.mods.alt || mods.alt),
      shift: Boolean(key.mods.shift || mods.shift)
    };
    return { data: encodeKey(key.name, merged, modes) || data, used: true };
  }
  if (Array.from(data).length === 1) return { data: applyModifiers(data, mods), used: true };
  return { data, used: false };
}

// A paste made with the browser's own Paste (its menu, or Cmd/Ctrl+V) reaches
// the terminal's input like typing, but it is not typing: held modifiers leave
// it alone, whatever its length. A host calls watchPaste on each terminal's
// element. The event is "in flight" only while the browser is delivering it,
// which is exactly when the terminal hands the pasted text on.
let pasteInFlight = null;
const pasting = () => Boolean(pasteInFlight && pasteInFlight.eventPhase !== 0);

/**
 * The text in a terminal, as the program wrote it. A long line the terminal
 * wrapped onto several rows comes back as one line, so a copied address or
 * command is whole. xterm marks a row that continues the one above; such rows
 * are joined with nothing between them. A space the program wrote at the edge
 * is kept (it is a written cell); only cells never written are dropped.
 *
 * @param {{length:number, getLine:(index:number)=>({isWrapped:boolean, translateToString:(trimRight?:boolean)=>string}|undefined)}} buffer
 *   an xterm buffer, for example term.buffer.active
 * @returns {string} the lines, joined with newlines, without blank lines at the end
 */
export function bufferText(buffer) {
  if (!buffer || typeof buffer.getLine !== 'function') return '';
  const lines = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const row = buffer.getLine(index);
    const text = row ? row.translateToString(true) : '';
    if (row && row.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join('\n');
}

/**
 * Tell the deck when a terminal is being pasted into by the browser itself.
 * @param {Element} element  the terminal's element
 * @returns {() => void} stops watching
 */
export function watchPaste(element) {
  if (!element || typeof element.addEventListener !== 'function') return () => {};
  const note = (event) => { pasteInFlight = event; };
  // Capture: this must run before the terminal's own paste handler.
  element.addEventListener('paste', note, true);
  return () => element.removeEventListener('paste', note, true);
}

/**
 * Text a person wrote for a custom key, turned into bytes.
 * Understands ^C (caret notation), \e, \n (Enter), \t, \\ and \xNN.
 */
export function parseKeyText(source) {
  const text = String(source ?? '');
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '\\' && next !== undefined) {
      if (next === 'e') { out += ESC; i += 1; continue; }
      if (next === 'n' || next === 'r') { out += '\r'; i += 1; continue; }
      if (next === 't') { out += '\t'; i += 1; continue; }
      if (next === '\\') { out += '\\'; i += 1; continue; }
      if (next === '^') { out += '^'; i += 1; continue; }
      if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
        out += String.fromCharCode(parseInt(text.slice(i + 2, i + 4), 16));
        i += 3;
        continue;
      }
    }
    if (ch === '^' && next !== undefined) {
      const control = controlCode(next);
      if (control !== null) { out += control; i += 1; continue; }
    }
    out += ch;
  }
  return out;
}

/**
 * Custom keys are written one per line as `label = text`.
 * Blank lines and lines starting with # are ignored.
 */
export function parseCustomKeys(source) {
  const keys = [];
  for (const raw of String(source ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cut = line.indexOf('=');
    if (cut < 1) continue;
    const label = line.slice(0, cut).trim().slice(0, 12);
    const text = line.slice(cut + 1).trim();
    if (!label || !text) continue;
    keys.push({ label, send: parseKeyText(text), source: text });
    if (keys.length >= 36) break;
  }
  return keys;
}

// ─── Modifier state ─────────────────────────────────────────────────────────

export const MOD_OFF = 0;
export const MOD_ARMED = 1; // applies to the next key, then releases
export const MOD_LOCKED = 2; // stays until tapped again

export function createModifierState(onChange = () => {}) {
  const levels = { ctrl: MOD_OFF, alt: MOD_OFF, shift: MOD_OFF };
  return {
    level: (name) => levels[name] ?? MOD_OFF,
    active: () => ({ ctrl: levels.ctrl > 0, alt: levels.alt > 0, shift: levels.shift > 0 }),
    any: () => levels.ctrl > 0 || levels.alt > 0 || levels.shift > 0,
    /** off -> next key only -> locked -> off */
    cycle(name) {
      if (!(name in levels)) return;
      levels[name] = (levels[name] + 1) % 3;
      onChange();
    },
    /** A key was sent: one-shot modifiers release, locked ones stay. */
    consume() {
      let changed = false;
      for (const name of Object.keys(levels)) {
        if (levels[name] === MOD_ARMED) { levels[name] = MOD_OFF; changed = true; }
      }
      if (changed) onChange();
    },
    clear() {
      let changed = false;
      for (const name of Object.keys(levels)) {
        if (levels[name] !== MOD_OFF) { levels[name] = MOD_OFF; changed = true; }
      }
      if (changed) onChange();
    }
  };
}

// ─── 2. Viewport tracking ───────────────────────────────────────────────────

export const VIEWPORT_EVENT = 'inputdeck:viewport';
const KEYBOARD_MIN = 80; // a keyboard hides at least this much; toolbars hide less
const TYPING_MAX_HEIGHT = 560; // below this the chrome leaves while typing

/**
 * Where the visible screen is. With a software keyboard up, a phone keeps the
 * page the same size and shows only part of it, and may also slide that part
 * down the page. Both numbers matter: a layout that only subtracts the
 * keyboard's height ends up with its top off screen.
 */
export function measureViewport(win = window) {
  const vv = win.visualViewport;
  const layoutHeight = win.innerHeight;
  const height = vv ? vv.height : layoutHeight;
  const top = vv ? vv.offsetTop : 0;
  const hidden = Math.max(0, layoutHeight - height);
  const keyboardOpen = hidden > KEYBOARD_MIN;
  return {
    height: Math.round(height),
    top: Math.round(top),
    inset: Math.round(Math.max(0, layoutHeight - height - top)),
    keyboardOpen,
    typingMode: keyboardOpen && height < TYPING_MAX_HEIGHT
  };
}

/**
 * Publish the visible screen as CSS variables on <html> and classes on <body>:
 *   --vv-height, --vv-top, --keyboard-inset
 *   body.keyboard-open   a software keyboard is showing
 *   body.typing-mode     ...and the screen is short enough that page chrome
 *                        should give its room to the terminal
 *   body.hw-keyboard     a real keyboard is in use on a touch device
 * Returns a function that stops tracking.
 */
export function trackViewport({ win = window, onChange, hardwareKeyboard = true } = {}) {
  const doc = win.document;
  let last = '';
  // A key press that arrives while no software keyboard is showing most
  // likely came from a real keyboard. It is a guess (a floating tablet
  // keyboard looks the same), so it only removes the row of Enter and Space
  // stand-ins, never the deck.
  const coarse = () => Boolean(win.matchMedia && win.matchMedia('(pointer: coarse)').matches);
  const onKeyDown = (event) => {
    if (!hardwareKeyboard || !event.isTrusted || !coarse()) return;
    if (!event.key || event.key === 'Unidentified' || event.key === 'Process') return;
    if (measureViewport(win).keyboardOpen) return;
    doc.body.classList.add('hw-keyboard');
  };
  doc.addEventListener('keydown', onKeyDown, true);
  const update = () => {
    const state = measureViewport(win);
    if (state.keyboardOpen) doc.body.classList.remove('hw-keyboard');
    const root = doc.documentElement;
    root.style.setProperty('--vv-height', `${state.height}px`);
    root.style.setProperty('--vv-top', `${state.top}px`);
    root.style.setProperty('--keyboard-inset', `${state.inset}px`);
    doc.body.classList.toggle('keyboard-open', state.keyboardOpen);
    doc.body.classList.toggle('typing-mode', state.typingMode);
    const key = `${state.height}|${state.top}|${state.keyboardOpen}|${state.typingMode}`;
    if (key === last) return;
    last = key;
    if (typeof onChange === 'function') onChange(state);
    win.dispatchEvent(new CustomEvent(VIEWPORT_EVENT, { detail: state }));
  };
  const vv = win.visualViewport;
  vv?.addEventListener('resize', update);
  vv?.addEventListener('scroll', update);
  win.addEventListener('resize', update);
  win.addEventListener('orientationchange', update);
  update();
  return () => {
    doc.removeEventListener('keydown', onKeyDown, true);
    vv?.removeEventListener('resize', update);
    vv?.removeEventListener('scroll', update);
    win.removeEventListener('resize', update);
    win.removeEventListener('orientationchange', update);
  };
}

// ─── 3. The deck ────────────────────────────────────────────────────────────

const ICONS = {
  // 20x20, stroke icons. No emoji anywhere in the deck.
  more: '<circle cx="4.5" cy="10" r="1.4"/><circle cx="10" cy="10" r="1.4"/><circle cx="15.5" cy="10" r="1.4"/>',
  backspace: '<path d="M7 4.5h9.5a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H7L2.5 10 7 4.5Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="m9.5 8 4 4m0-4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  keyboard: '<rect x="2" y="5" width="16" height="10" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5 8h1m2 0h1m2 0h1m2 0h1M5 10.5h1m2 0h1m2 0h1m2 0h1M7 13h6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  enter: '<path d="M16 5v5a1.5 1.5 0 0 1-1.5 1.5H5m3-3-3 3 3 3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  edit: '<path d="m12.5 4.5 3 3L8 15H5v-3l7.5-7.5Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>'
};
const FILLED_ICONS = new Set(['more']);

function icon(name) {
  const fill = FILLED_ICONS.has(name) ? 'currentColor' : 'none';
  return `<svg viewBox="0 0 20 20" width="20" height="20" fill="${fill}" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}

const chord = (letter, title) => ({
  id: `ctrl-${letter}`, label: `^${letter.toUpperCase()}`, send: controlCode(letter), title: `Ctrl+${letter.toUpperCase()}: ${title}`
});
const symbol = (ch) => ({ id: `sym-${ch.charCodeAt(0)}`, label: ch, text: ch, title: ch });
const fn = (n) => ({ id: `f${n}`, label: `F${n}`, key: `f${n}`, title: `F${n}` });

/** Every key the deck knows, by id. */
export const KEYS = {
  esc: { id: 'esc', label: 'esc', key: 'esc', title: 'Escape' },
  tab: { id: 'tab', label: 'tab', key: 'tab', title: 'Tab' },
  ctrl: { id: 'ctrl', label: 'ctrl', mod: 'ctrl', title: 'Ctrl: tap for the next key, tap again to lock' },
  alt: { id: 'alt', label: 'alt', mod: 'alt', title: 'Alt: tap for the next key, tap again to lock' },
  shift: { id: 'shift', label: 'shift', mod: 'shift', title: 'Shift: tap for the next key, tap again to lock' },
  left: { id: 'left', label: '←', key: 'left', repeat: true, title: 'Left' },
  down: { id: 'down', label: '↓', key: 'down', repeat: true, title: 'Down' },
  up: { id: 'up', label: '↑', key: 'up', repeat: true, title: 'Up' },
  right: { id: 'right', label: '→', key: 'right', repeat: true, title: 'Right' },
  home: { id: 'home', label: 'home', key: 'home', title: 'Home' },
  end: { id: 'end', label: 'end', key: 'end', title: 'End' },
  pgup: { id: 'pgup', label: 'pgup', key: 'pgup', repeat: true, title: 'Page Up' },
  pgdn: { id: 'pgdn', label: 'pgdn', key: 'pgdn', repeat: true, title: 'Page Down' },
  ins: { id: 'ins', label: 'ins', key: 'ins', title: 'Insert' },
  del: { id: 'del', label: 'del', key: 'del', repeat: true, title: 'Delete forward' },
  backspace: { id: 'backspace', icon: 'backspace', key: 'backspace', repeat: true, title: 'Backspace' },
  enter: { id: 'enter', icon: 'enter', key: 'enter', title: 'Enter', span: 2 },
  space: { id: 'space', label: 'space', key: 'space', repeat: true, title: 'Space', span: 2 },
  shifttab: { id: 'shifttab', label: '⇧tab', send: `${CSI}Z`, title: 'Shift+Tab' },
  paste: { id: 'paste', label: 'paste', action: 'paste', title: 'Paste the clipboard into the terminal' },
  copy: { id: 'copy', label: 'copy', action: 'copy', title: 'Copy from the terminal' },
  keyboard: { id: 'keyboard', icon: 'keyboard', action: 'keyboard', title: 'Show or hide the keyboard' },
  more: { id: 'more', icon: 'more', action: 'more', title: 'More keys' },
  editkeys: { id: 'editkeys', icon: 'edit', action: 'editkeys', title: 'Edit your keys' },
  y: { id: 'y', label: 'y', text: 'y', title: 'y' },
  n: { id: 'n', label: 'n', text: 'n', title: 'n' },
  q: { id: 'q', label: 'q', text: 'q', title: 'q' }
};
for (let n = 1; n <= 12; n += 1) KEYS[`f${n}`] = fn(n);
for (const [letter, title] of [
  ['c', 'interrupt'], ['d', 'end of input'], ['z', 'suspend'], ['r', 'search history'],
  ['l', 'clear screen'], ['a', 'start of line'], ['e', 'end of line'], ['w', 'delete word'],
  ['u', 'delete to start'], ['k', 'delete to end'], ['b', 'the tmux and herdr prefix'], ['x', 'exit (nano)'],
  ['o', 'save (nano)'], ['j', 'new line'], ['t', 'swap characters'], ['g', 'cancel'],
  ['v', 'next character as typed'], ['y', 'paste what was cut'], ['p', 'previous'], ['n', 'next']
]) {
  const key = chord(letter, title);
  KEYS[key.id] = key;
}
const SYMBOLS = ['~', '/', '|', '-', '_', '\\', '*', '`', '{', '}', '[', ']', '<', '>', '=', '#', '^', '+'];
for (const ch of SYMBOLS) { const key = symbol(ch); KEYS[key.id] = key; }
const sym = (ch) => `sym-${ch.charCodeAt(0)}`;

/**
 * Row one, most needed first. It ends with two controls: more keys, and the
 * keyboard. A phone shows the first eight; a wider screen shows more of them.
 */
export const PRIMARY = ['esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right', 'shift', 'home', 'end', 'pgup', 'pgdn', 'del', 'paste', 'copy'];

/**
 * Row two: one strip of keys, swiped sideways. Each set is ten keys, so on a
 * phone a set fills the row exactly. On the phone keyboard these are the
 * symbols two taps away, or not there at all.
 */
export const GROUPS = [
  { name: 'Edit', keys: ['paste', 'copy', 'shift', 'shifttab', 'home', 'end', 'pgup', 'pgdn', 'ins', 'del'] },
  { name: 'Ctrl', keys: ['ctrl-c', 'ctrl-d', 'ctrl-z', 'ctrl-r', 'ctrl-l', 'ctrl-a', 'ctrl-e', 'ctrl-w', 'ctrl-u', 'ctrl-b'] },
  { name: 'More Ctrl', keys: ['ctrl-k', 'ctrl-x', 'ctrl-o', 'ctrl-j', 'ctrl-t', 'ctrl-g', 'ctrl-v', 'ctrl-y', 'ctrl-p', 'ctrl-n'] },
  { name: 'Function keys', keys: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10'] },
  { name: 'F11, F12 and symbols', keys: ['f11', 'f12', ...['~', '/', '|', '-', '_', '\\', '*', '`'].map(sym)] },
  { name: 'Brackets', keys: ['{', '}', '[', ']', '<', '>', '=', '#', '^', '+'].map(sym) }
];

/** Shown only while the keyboard is away: what a full-screen program asks for. */
export const CLOSED_ROW = ['enter', 'space', 'backspace', 'y', 'n', 'q'];

const MIN_COLUMNS = 10; // the phone keyboard's own top row is ten keys wide
const MAX_COLUMNS = 18;
const KEY_PITCH = 45; // key plus gap, in CSS px, used to decide how many fit

/**
 * How the keys fall into rows for a given width.
 * @returns {{columns:number, compact:boolean, primary:string[], groups:{name:string, keys:string[]}[]}}
 */
export function layoutFor(width, customKeys = []) {
  const columns = Math.max(MIN_COLUMNS, Math.min(MAX_COLUMNS, Math.floor((width - 8) / KEY_PITCH)));
  const compact = columns === MIN_COLUMNS;
  const primary = [...PRIMARY.slice(0, columns - 2), 'more', 'keyboard'];
  const groups = [];
  for (const group of GROUPS) {
    // A key already in row one is not repeated in row two.
    const keys = group.keys.filter((id) => !primary.includes(id));
    if (keys.length) groups.push({ name: group.name, keys });
  }
  const mine = customKeys.map((_, index) => `custom-${index}`);
  const yours = [];
  if (compact) {
    for (let i = 0; i < mine.length || i === 0; i += columns - 1) {
      yours.push({ name: 'Yours', keys: [...mine.slice(i, i + columns - 1), 'editkeys'] });
    }
  } else {
    yours.push({ name: 'Yours', keys: [...mine, 'editkeys'] });
  }
  // Keys a person made for themselves come first once there are any.
  return { columns, compact, primary, groups: mine.length ? [...yours, ...groups] : [...groups, ...yours] };
}

const STORE_EXPANDED = 'townmouse.deck.expanded';
const STORE_EXPANDED_AWAY = 'townmouse.deck.expanded.away';
const STORE_PAGE = 'townmouse.deck.page';
const STORE_CUSTOM = 'townmouse.deck.custom';
// A key that repeats: how long a finger must rest on it before that counts as
// holding it, how far it may wander and still be pressing, when the repeats
// begin (counted from the touch) and how fast they come.
const HOLD_AFTER = 180;
const PRESS_SLOP = 10;
const REPEAT_DELAY = 380;
const REPEAT_EVERY = 70;
const COPY_VIEW_LINES = 2000;

const defaultStorage = {
  get(key, fallback = '') {
    try { const value = window.localStorage.getItem(key); return value === null ? fallback : value; } catch (_) { return fallback; }
  },
  set(key, value) {
    try { window.localStorage.setItem(key, value); } catch (_) { /* storage may be blocked */ }
  }
};

/**
 * Build the deck.
 *
 * @param {object} host
 * @param {HTMLElement} host.mount          where the deck is drawn
 * @param {(bytes:string)=>void} host.send  bytes to the shell
 * @param {()=>void} host.focus             give the terminal the keyboard
 * @param {()=>void} [host.blur]            take the keyboard away
 * @param {()=>boolean} [host.isFocused]    does the terminal have the keyboard
 * @param {(text:string, target?:any)=>(void|boolean)} [host.paste] deliver pasted text (defaults to
 *   send); return false when nothing was delivered
 * @param {()=>any} [host.pasteTarget]      called at the moment the person asks to paste. What it
 *   returns is handed back to host.paste with the text, which can be much later: the clipboard may
 *   ask the person first, and the paste sheet stays open as long as they like. A host whose
 *   terminal can change in that time uses it to refuse a paste meant for another terminal.
 * @param {()=>string} [host.getSelection]  selected terminal text
 * @param {()=>string} [host.getText]       terminal text for the copy view
 * @param {()=>{applicationCursor?:boolean}} [host.modes]
 * @param {(message:string)=>void} [host.notify]
 * @param {()=>Array<{id:string,label:string|(()=>string),title?:string,onPress:Function,pressed?:()=>boolean,disabled?:()=>boolean}>} [host.extraKeys]
 *        keys the page adds; shown in the row for when the keyboard is away
 * @param {{get:Function,set:Function}} [host.storage]
 * @param {'dark'|'light'} [host.scheme]    for a page that is always one or
 *        the other; left out, the deck follows the device
 */
export function createInputDeck(host) {
  if (!host || !host.mount || typeof host.send !== 'function') {
    throw new Error('createInputDeck needs a mount element and a send function');
  }
  const doc = host.mount.ownerDocument;
  const win = doc.defaultView;
  const storage = host.storage || defaultStorage;
  const notify = (message) => { if (typeof host.notify === 'function') host.notify(message); };
  const root = host.mount;
  root.classList.add('input-deck');
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', 'Terminal keys');
  if (host.scheme === 'dark' || host.scheme === 'light') root.dataset.scheme = host.scheme;

  let emitting = false; // true while the deck itself is sending
  // "More keys" is remembered twice. While typing, the strip of extra keys
  // starts open: that is where paste, copy and the function keys are. With
  // the keyboard away it starts closed, so reading gets the room.
  let expandedTyping = storage.get(STORE_EXPANDED, '1') !== '0';
  let expandedAway = storage.get(STORE_EXPANDED_AWAY, '0') === '1';
  const isExpanded = () => (keyboardOpen ? expandedTyping : expandedAway);
  let pageIndex = Number.parseInt(storage.get(STORE_PAGE, '0'), 10) || 0;
  let customKeys = parseCustomKeys(storage.get(STORE_CUSTOM, ''));
  let keyboardOpen = measureViewport(win).keyboardOpen;
  let layout = null;
  let tape = null;
  let groupStarts = [];
  let dots = null;
  let overlay = null;
  let destroyed = false;
  const disposers = [];
  const listen = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    disposers.push(() => target.removeEventListener(type, handler, options));
  };

  const modifiers = createModifierState(() => syncModifierKeys());

  function syncModifierKeys() {
    root.querySelectorAll('[data-mod]').forEach((button) => {
      const level = modifiers.level(button.dataset.mod);
      button.classList.toggle('is-armed', level === MOD_ARMED);
      button.classList.toggle('is-locked', level === MOD_LOCKED);
      button.setAttribute('aria-pressed', level === MOD_OFF ? 'false' : 'true');
      const name = button.dataset.mod;
      const state = level === MOD_LOCKED ? 'locked' : level === MOD_ARMED ? 'on for the next key' : 'off';
      button.setAttribute('aria-label', `${name[0].toUpperCase()}${name.slice(1)}, ${state}`);
    });
  }

  function extraKeys() {
    const keys = typeof host.extraKeys === 'function' ? host.extraKeys() : null;
    return Array.isArray(keys) ? keys.filter((key) => key && key.id && typeof key.onPress === 'function') : [];
  }

  function keyFor(id) {
    if (id.startsWith('extra-')) {
      const extra = extraKeys().find((key) => `extra-${key.id}` === id);
      if (!extra) return null;
      const label = typeof extra.label === 'function' ? extra.label() : extra.label;
      return { id, label: label || extra.id, title: extra.title || label || extra.id, run: extra.onPress, extra };
    }
    if (id.startsWith('custom-')) {
      const index = Number.parseInt(id.slice(7), 10);
      const custom = customKeys[index];
      if (!custom) return null;
      return { id, label: custom.label, send: custom.send, title: custom.source, custom: true };
    }
    return KEYS[id] || KEYS[`sym-${id.charCodeAt(0)}`] || null;
  }

  function emit(bytes) {
    if (!bytes) return;
    emitting = true;
    try { host.send(bytes); } finally { emitting = false; }
  }

  /** Send what a deck key means, with the held modifiers. */
  function press(key) {
    if (key.mod) { modifiers.cycle(key.mod); return; }
    if (key.action) { runAction(key.action); return; }
    if (key.run) { key.run(); syncExtraKeys(); return; }
    const mods = modifiers.active();
    let bytes = '';
    if (key.key) bytes = encodeKey(key.key, mods, typeof host.modes === 'function' ? host.modes() || {} : {});
    else if (key.text !== undefined) bytes = applyModifiers(key.text, mods);
    else if (key.send !== undefined) bytes = key.send; // a fixed chord ignores modifiers
    emit(bytes);
    modifiers.consume();
  }

  function runAction(action) {
    if (action === 'more') { setExpanded(!isExpanded()); return; }
    if (action === 'keyboard') { toggleKeyboard(); return; }
    if (action === 'paste') { void pasteFromClipboard(); return; }
    if (action === 'copy') { copyFromTerminal(); return; }
    if (action === 'editkeys') { openKeyEditor(); }
  }

  function terminalFocused() {
    return typeof host.isFocused === 'function' ? Boolean(host.isFocused()) : false;
  }

  function toggleKeyboard() {
    if (terminalFocused() && keyboardOpen) {
      if (typeof host.blur === 'function') host.blur();
      else doc.activeElement?.blur?.();
    } else {
      host.focus();
    }
  }

  // ── Paste ────────────────────────────────────────────────────────────────
  // The terminal a paste is for is the one in front of the person when they
  // ask. The text arrives later, and the host is handed its own answer back
  // so it can tell whether that is still the terminal it would reach.
  function pasteTarget() {
    return typeof host.pasteTarget === 'function' ? host.pasteTarget() : undefined;
  }

  /** @returns {boolean} false when there was nothing to deliver or the host refused it */
  function deliverPaste(text, target) {
    if (!text) return false;
    emitting = true;
    try {
      if (typeof host.paste === 'function') return host.paste(text, target) !== false;
      host.send(text);
      return true;
    } finally { emitting = false; }
  }

  async function pasteFromClipboard() {
    const hadKeyboard = terminalFocused();
    const target = pasteTarget();
    const clipboard = win.navigator.clipboard;
    if (clipboard && typeof clipboard.readText === 'function') {
      try {
        const text = await clipboard.readText();
        if (text) { if (deliverPaste(text, target) && hadKeyboard) host.focus(); return; }
        notify('The clipboard is empty.');
        return;
      } catch (_) {
        // Denied, or this browser wants its own Paste control: fall through.
      }
    }
    openPasteField(target);
  }

  function openPasteField(target = pasteTarget()) {
    const view = openOverlay('Paste into the terminal');
    const field = doc.createElement('textarea');
    field.className = 'input-deck-field';
    field.setAttribute('aria-label', 'Paste here');
    field.placeholder = 'Paste here';
    field.autocapitalize = 'off';
    field.autocomplete = 'off';
    field.spellcheck = false;
    field.setAttribute('autocorrect', 'off');
    const send = overlayButton('Send to terminal', () => {
      const text = field.value;
      closeOverlay();
      if (deliverPaste(text, target) || !text) host.focus();
    }, 'primary');
    field.addEventListener('paste', (event) => {
      const text = event.clipboardData?.getData('text/plain');
      if (!text) return;
      event.preventDefault();
      closeOverlay();
      if (deliverPaste(text, target)) host.focus();
    });
    view.body.append(field);
    view.actions.append(send);
    field.focus();
  }

  // ── Copy ─────────────────────────────────────────────────────────────────
  async function writeClipboard(text) {
    const clipboard = win.navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      try { await clipboard.writeText(text); return true; } catch (_) { /* fall back below */ }
    }
    try {
      const scratch = doc.createElement('textarea');
      scratch.value = text;
      scratch.setAttribute('readonly', '');
      scratch.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
      doc.body.append(scratch);
      scratch.select();
      const ok = doc.execCommand('copy');
      scratch.remove();
      return ok;
    } catch (_) { return false; }
  }

  function copyFromTerminal() {
    const selection = typeof host.getSelection === 'function' ? host.getSelection() : '';
    if (selection) {
      const hadKeyboard = terminalFocused();
      void writeClipboard(selection).then((ok) => {
        notify(ok ? 'Copied the selection.' : 'This browser would not copy. Use the copy view.');
        if (hadKeyboard) host.focus();
      });
      return;
    }
    openCopyView();
  }

  function openCopyView() {
    const all = typeof host.getText === 'function' ? String(host.getText() || '') : '';
    const lines = all.split('\n');
    const shown = lines.slice(-COPY_VIEW_LINES).join('\n');
    // Reading and selecting want the whole screen: the keyboard steps aside
    // and comes back when the view closes.
    const hadKeyboard = terminalFocused();
    if (hadKeyboard) {
      if (typeof host.blur === 'function') host.blur();
      else doc.activeElement?.blur?.();
    }
    const view = openOverlay('Copy from the terminal', () => { if (hadKeyboard) host.focus(); });
    const text = doc.createElement('pre');
    text.className = 'input-deck-text';
    text.tabIndex = 0;
    text.setAttribute('aria-label', 'Terminal text. Select what you need, or copy all of it.');
    text.textContent = shown || 'The terminal has no text yet.';
    view.body.append(text);
    view.actions.append(overlayButton('Copy all', () => {
      void writeClipboard(shown).then((ok) => {
        notify(ok ? 'Copied the terminal text.' : 'This browser would not copy. Select the text and use its Copy.');
        if (ok) closeOverlay();
      });
    }, 'primary'));
    // Start at the newest output, where a person was just looking.
    win.requestAnimationFrame(() => { text.scrollTop = text.scrollHeight; });
  }

  // ── Custom keys ──────────────────────────────────────────────────────────
  function openKeyEditor() {
    const view = openOverlay('Your keys');
    const help = doc.createElement('p');
    help.className = 'input-deck-help';
    help.textContent = 'One key per line: label = what it types. Use ^C for Ctrl+C, \\n for Enter, \\e for Escape, \\t for Tab.';
    const field = doc.createElement('textarea');
    field.className = 'input-deck-field input-deck-field-tall';
    field.setAttribute('aria-label', 'Your keys, one per line');
    field.placeholder = 'gs = git status\\n\ntmux = ^B\nquit vim = \\e:q!\\n';
    field.autocapitalize = 'off';
    field.autocomplete = 'off';
    field.spellcheck = false;
    field.setAttribute('autocorrect', 'off');
    field.value = storage.get(STORE_CUSTOM, '');
    view.body.append(help, field);
    view.actions.append(overlayButton('Save', () => {
      storage.set(STORE_CUSTOM, field.value);
      customKeys = parseCustomKeys(field.value);
      closeOverlay();
      // Saved keys lead the strip; show them.
      if (customKeys.length) { pageIndex = 0; storage.set(STORE_PAGE, '0'); }
      render();
      notify(customKeys.length ? `Saved ${customKeys.length} ${customKeys.length === 1 ? 'key' : 'keys'}.` : 'No keys saved.');
    }, 'primary'));
    field.focus();
  }

  // ── Overlay (paste field, copy view, key editor) ─────────────────────────
  function overlayButton(label, onClick, tone = '') {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = `input-deck-button${tone ? ` is-${tone}` : ''}`;
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
  }

  let overlayClosed = null;
  function openOverlay(title, onClose = null) {
    closeOverlay();
    overlayClosed = onClose;
    const panel = doc.createElement('section');
    panel.className = 'input-deck-overlay';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', title);
    if (root.dataset.scheme) panel.dataset.scheme = root.dataset.scheme;
    const bar = doc.createElement('header');
    bar.className = 'input-deck-overlay-bar';
    const heading = doc.createElement('h2');
    heading.textContent = title;
    const actions = doc.createElement('div');
    actions.className = 'input-deck-overlay-actions';
    const close = overlayButton('Close', () => { closeOverlay(); });
    bar.append(heading, actions);
    actions.append(close);
    const body = doc.createElement('div');
    body.className = 'input-deck-overlay-body';
    panel.append(bar, body);
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); closeOverlay(); }
    });
    (host.overlayRoot || doc.body).append(panel);
    overlay = panel;
    return { panel, body, actions: { append: (...nodes) => actions.prepend(...nodes) } };
  }

  function closeOverlay() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    const after = overlayClosed;
    overlayClosed = null;
    if (typeof after === 'function') after();
  }

  // ── Rendering ────────────────────────────────────────────────────────────
  function makeButton(id) {
    const key = keyFor(id);
    if (!key) return null;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'deck-key';
    button.dataset.key = key.id;
    button.tabIndex = -1; // the deck never takes the keyboard from the terminal
    if (key.icon) { button.innerHTML = icon(key.icon); button.classList.add('has-icon'); } else button.textContent = key.label;
    if (key.title) { button.title = key.title; button.setAttribute('aria-label', key.title); }
    if (key.mod) { button.dataset.mod = key.mod; button.classList.add('is-modifier'); }
    if (key.action) button.classList.add('is-action');
    if (key.id.startsWith('ctrl-')) button.classList.add('is-chord');
    if (['left', 'down', 'up', 'right'].includes(key.id)) button.classList.add('is-arrow');
    if (key.custom) button.classList.add('is-custom');
    if (key.extra) { button.classList.add('is-action', 'is-extra'); button.dataset.extra = key.extra.id; }
    if (key.span) button.style.gridColumn = `span ${key.span}`;
    if (key.repeat) button.dataset.repeat = '1';
    return button;
  }

  function makeRow(className, ids, columns) {
    const row = doc.createElement('div');
    row.className = `deck-row ${className}`;
    row.style.setProperty('--deck-columns', String(columns));
    for (const id of ids) {
      const button = makeButton(id);
      if (button) row.append(button);
    }
    return row;
  }

  function render() {
    if (destroyed) return;
    const width = root.clientWidth || win.innerWidth;
    layout = layoutFor(width, customKeys);
    pageIndex = Math.max(0, Math.min(pageIndex, layout.groups.length - 1));
    root.replaceChildren();
    root.style.setProperty('--deck-columns', String(layout.columns));
    root.dataset.columns = String(layout.columns);
    root.classList.toggle('is-compact', layout.compact);

    const primary = makeRow('deck-row-primary', layout.primary, layout.columns);

    tape = doc.createElement('div');
    tape.className = 'deck-tape';
    tape.setAttribute('role', 'group');
    tape.setAttribute('aria-label', 'More keys. Swipe sideways for other sets.');
    groupStarts = [];
    layout.groups.forEach((group, index) => {
      group.keys.forEach((id, position) => {
        const button = makeButton(id);
        if (!button) return;
        button.dataset.group = String(index);
        if (position === 0) { button.classList.add('is-group-start'); groupStarts[index] = button; }
        tape.append(button);
      });
    });
    dots = doc.createElement('div');
    dots.className = 'deck-dots';
    dots.setAttribute('aria-hidden', 'true');
    layout.groups.forEach(() => dots.append(doc.createElement('i')));

    const closed = makeRow('deck-row-closed', [...CLOSED_ROW, ...extraKeys().map((key) => `extra-${key.id}`)], layout.columns);

    root.append(primary, dots, tape, closed);
    tape.addEventListener('scroll', onTapeScroll, { passive: true });
    applyState();
    syncModifierKeys();
    syncExtraKeys();
    showGroup(pageIndex);
  }


  /** Bring a set to the left edge of the strip, without animating. */
  function showGroup(index) {
    const start = groupStarts[index];
    if (!tape || !start || !tape.firstElementChild) return;
    tape.scrollLeft = start.offsetLeft - tape.firstElementChild.offsetLeft;
    syncDots();
  }

  /** A page's own key may be a toggle (voice is); show whether it is on. */
  function syncExtraKeys() {
    const keys = extraKeys();
    root.querySelectorAll('[data-extra]').forEach((button) => {
      const extra = keys.find((key) => key.id === button.dataset.extra);
      if (!extra) return;
      const on = typeof extra.pressed === 'function' && Boolean(extra.pressed());
      button.classList.toggle('is-armed', on);
      if (typeof extra.pressed === 'function') button.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (typeof extra.label === 'function') button.textContent = extra.label();
      if (typeof extra.disabled === 'function') button.disabled = Boolean(extra.disabled());
    });
  }

  function syncDots() {
    if (!dots) return;
    [...dots.children].forEach((dot, index) => dot.classList.toggle('is-current', index === pageIndex));
    const more = root.querySelector('[data-key="more"]');
    if (more && layout) {
      const name = layout.groups[pageIndex]?.name || 'More keys';
      const open = isExpanded();
      more.setAttribute('aria-expanded', open ? 'true' : 'false');
      more.setAttribute('aria-label', open ? `Hide more keys (showing ${name})` : 'More keys');
      more.classList.toggle('is-on', open);
    }
  }

  let scrollFrame = 0;
  function onTapeScroll() {
    if (scrollFrame) return;
    scrollFrame = win.requestAnimationFrame(() => {
      scrollFrame = 0;
      if (!tape || !tape.clientWidth || !tape.firstElementChild) return;
      const base = tape.firstElementChild.offsetLeft;
      const half = tape.firstElementChild.offsetWidth / 2;
      let next = 0;
      groupStarts.forEach((start, index) => {
        if (start && start.offsetLeft - base <= tape.scrollLeft + half) next = index;
      });
      // At the far end the last set is in view even if it cannot reach the edge.
      if (tape.scrollLeft >= tape.scrollWidth - tape.clientWidth - 1) next = groupStarts.length - 1;
      if (next === pageIndex) return;
      pageIndex = next;
      storage.set(STORE_PAGE, String(pageIndex));
      syncDots();
    });
  }

  function applyState() {
    const wasExpanded = root.classList.contains('is-expanded');
    root.classList.toggle('is-expanded', isExpanded());
    root.classList.toggle('is-keyboard-open', keyboardOpen);
    // The strip was not laid out while hidden; put its set back in place.
    if (!wasExpanded && isExpanded()) showGroup(pageIndex);
    root.querySelectorAll('[data-key="keyboard"]').forEach((button) => {
      const label = keyboardOpen ? 'Hide the keyboard' : 'Show the keyboard';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.classList.toggle('is-on', keyboardOpen);
    });
    syncDots();
  }

  function setExpanded(next) {
    if (keyboardOpen) {
      expandedTyping = Boolean(next);
      storage.set(STORE_EXPANDED, expandedTyping ? '1' : '0');
    } else {
      expandedAway = Boolean(next);
      storage.set(STORE_EXPANDED_AWAY, expandedAway ? '1' : '0');
    }
    applyState();
  }

  // ── Pointer handling ─────────────────────────────────────────────────────
  // A tap on the deck must not take the keyboard away from the terminal, so
  // the default action of mousedown (moving focus) is cancelled. Touch
  // scrolling of the key pages is left alone: it happens before mousedown.
  listen(root, 'mousedown', (event) => { event.preventDefault(); });

  // Keys that repeat (Backspace, the arrows) act once for a tap and keep
  // going while held. Which it is cannot be known when the finger lands: it
  // may be the start of a swipe, and a swipe up from the keys opens the
  // command history. So the key waits. It acts when the finger lifts where it
  // landed, or once it has rested there long enough to be a hold. A finger
  // that travels was never pressing the key: nothing is sent, and a held
  // modifier is not used up.
  let repeatTimer = 0;
  let repeatKey = null;
  let pressing = null; // { key, x, y, pointer, acted }: a key that repeats, under a finger
  const stopRepeat = () => {
    if (repeatTimer) { win.clearTimeout(repeatTimer); repeatTimer = 0; }
    repeatKey = null;
  };
  const tick = () => {
    if (!repeatKey) return;
    const held = modifiers.active();
    emit(repeatKey.key ? encodeKey(repeatKey.key, held, typeof host.modes === 'function' ? host.modes() || {} : {}) : '');
    repeatTimer = win.setTimeout(tick, REPEAT_EVERY);
  };
  const holdBegins = () => {
    if (!pressing || pressing.acted) return;
    pressing.acted = true;
    press(pressing.key);
    repeatKey = pressing.key;
    repeatTimer = win.setTimeout(tick, REPEAT_DELAY - HOLD_AFTER);
  };
  const liftKeys = () => {
    root.querySelectorAll('.deck-key.is-down').forEach((button) => button.classList.remove('is-down'));
  };
  const abandonPress = () => {
    pressing = null;
    stopRepeat();
    liftKeys();
  };
  listen(root, 'pointerdown', (event) => {
    const button = event.target.closest?.('.deck-key');
    if (!button || !root.contains(button)) return;
    button.classList.add('is-down');
    if (!button.dataset.repeat || button.closest('.deck-tape')) return;
    const key = keyFor(button.dataset.key);
    if (!key) return;
    stopRepeat();
    pressing = { key, x: event.clientX, y: event.clientY, pointer: event.pointerId, acted: false };
    repeatTimer = win.setTimeout(holdBegins, HOLD_AFTER);
  });
  listen(win, 'pointermove', (event) => {
    if (!pressing || event.pointerId !== pressing.pointer) return;
    if (Math.hypot(event.clientX - pressing.x, event.clientY - pressing.y) <= PRESS_SLOP) return;
    abandonPress(); // a swipe, not a press
  });
  listen(win, 'pointerup', (event) => {
    const tapped = pressing && !pressing.acted && event.pointerId === pressing.pointer ? pressing.key : null;
    abandonPress();
    if (tapped) press(tapped); // lifted where it landed: one press
  });
  listen(win, 'pointercancel', abandonPress);
  listen(win, 'blur', abandonPress);
  listen(root, 'click', (event) => {
    const button = event.target.closest?.('.deck-key');
    if (!button || !root.contains(button)) return;
    // A key that repeats is handled by the pointer that pressed it. Its click
    // counts only when no pointer made it (a switch, a screen reader, a test).
    if (button.dataset.repeat && !button.closest('.deck-tape') && event.detail > 0) return;
    const key = keyFor(button.dataset.key);
    if (key) press(key);
  });
  listen(root, 'contextmenu', (event) => { event.preventDefault(); });

  // ── Environment ──────────────────────────────────────────────────────────
  listen(win, VIEWPORT_EVENT, (event) => {
    const next = Boolean(event.detail?.keyboardOpen);
    if (next === keyboardOpen) return;
    keyboardOpen = next;
    applyState();
  });

  let resizeFrame = 0;
  const resized = () => {
    if (resizeFrame) return;
    resizeFrame = win.requestAnimationFrame(() => {
      resizeFrame = 0;
      if (destroyed || !layout) return;
      const next = layoutFor(root.clientWidth || win.innerWidth, customKeys);
      if (next.columns !== layout.columns) render();
      else showGroup(pageIndex);
    });
  };
  if (typeof win.ResizeObserver === 'function') {
    const observer = new win.ResizeObserver(resized);
    observer.observe(root);
    disposers.push(() => observer.disconnect());
  } else {
    listen(win, 'resize', resized);
  }

  render();

  return {
    element: root,
    modifiers,
    /**
     * Run text typed on a real or system keyboard through the held modifiers.
     * Call this on the terminal's own input before it is sent to the shell.
     */
    transformTyped(data) {
      if (emitting || pasting() || !modifiers.any() || typeof data !== 'string' || !data) return data;
      const typed = modifyTyped(data, modifiers.active(), typeof host.modes === 'function' ? host.modes() || {} : {});
      if (typed.used) modifiers.consume();
      return typed.data;
    },
    /** Press a key by id, as a tap would. For tests and for host shortcuts. */
    press(id) { const key = keyFor(id); if (key) press(key); },
    setExpanded,
    isExpanded,
    layout: () => layout,
    refresh: render,
    syncExtraKeys,
    closeOverlay,
    destroy() {
      destroyed = true;
      stopRepeat();
      closeOverlay();
      disposers.splice(0).forEach((dispose) => dispose());
      root.replaceChildren();
      root.classList.remove('input-deck', 'is-expanded', 'is-keyboard-open');
    }
  };
}
