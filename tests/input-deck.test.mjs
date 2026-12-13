// The bytes a key means, the modifiers that change them, custom keys, and how
// the keys fall into rows. Pure functions only: no browser needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeKey, applyModifiers, controlCode, modifierParam, parseKeyText, parseCustomKeys,
  createModifierState, MOD_OFF, MOD_ARMED, MOD_LOCKED, layoutFor, KEYS, PRIMARY, GROUPS, CLOSED_ROW,
  decodeKey, modifyTyped, bufferText
} from '../public/input-deck.mjs';

const ESC = '\x1b';

test('cursor keys follow the terminal mode and take xterm modifier parameters', () => {
  assert.equal(encodeKey('up'), `${ESC}[A`);
  assert.equal(encodeKey('left', {}, { applicationCursor: true }), `${ESC}OD`);
  assert.equal(encodeKey('right', { ctrl: true }), `${ESC}[1;5C`);
  assert.equal(encodeKey('left', { alt: true }), `${ESC}[1;3D`);
  assert.equal(encodeKey('up', { shift: true, ctrl: true }), `${ESC}[1;6A`);
  // A modified key is the same in both modes.
  assert.equal(encodeKey('home', { shift: true }, { applicationCursor: true }), `${ESC}[1;2H`);
  assert.equal(encodeKey('end'), `${ESC}[F`);
});

test('every function key has its xterm sequence, plain and modified', () => {
  const plain = {
    f1: `${ESC}OP`, f2: `${ESC}OQ`, f3: `${ESC}OR`, f4: `${ESC}OS`,
    f5: `${ESC}[15~`, f6: `${ESC}[17~`, f7: `${ESC}[18~`, f8: `${ESC}[19~`,
    f9: `${ESC}[20~`, f10: `${ESC}[21~`, f11: `${ESC}[23~`, f12: `${ESC}[24~`
  };
  for (const [name, bytes] of Object.entries(plain)) assert.equal(encodeKey(name), bytes, name);
  assert.equal(encodeKey('f1', { shift: true }), `${ESC}[1;2P`);
  assert.equal(encodeKey('f5', { ctrl: true }), `${ESC}[15;5~`);
  assert.equal(encodeKey('f12', { alt: true, shift: true }), `${ESC}[24;4~`);
});

test('editing keys: page, insert, forward delete, backspace, tab, enter, escape, space', () => {
  assert.equal(encodeKey('pgup'), `${ESC}[5~`);
  assert.equal(encodeKey('pgdn', { shift: true }), `${ESC}[6;2~`);
  assert.equal(encodeKey('ins'), `${ESC}[2~`);
  assert.equal(encodeKey('del'), `${ESC}[3~`);
  assert.equal(encodeKey('backspace'), '\x7f');
  assert.equal(encodeKey('backspace', { alt: true }), `${ESC}\x7f`);
  assert.equal(encodeKey('backspace', { ctrl: true }), '\x08');
  assert.equal(encodeKey('tab'), '\t');
  assert.equal(encodeKey('tab', { shift: true }), `${ESC}[Z`);
  assert.equal(encodeKey('enter'), '\r');
  assert.equal(encodeKey('enter', { alt: true }), `${ESC}\r`);
  assert.equal(encodeKey('esc'), ESC);
  assert.equal(encodeKey('space', { ctrl: true }), '\x00');
  assert.equal(encodeKey('nonsense'), '');
  assert.equal(modifierParam({ ctrl: true, alt: true, shift: true }), 8);
});

test('Ctrl turns a typed character into its control code', () => {
  assert.equal(controlCode('c'), '\x03');
  assert.equal(controlCode('C'), '\x03');
  assert.equal(controlCode('a'), '\x01');
  assert.equal(controlCode('z'), '\x1a');
  assert.equal(controlCode('['), ESC);
  assert.equal(controlCode('\\'), '\x1c');
  assert.equal(controlCode(']'), '\x1d');
  assert.equal(controlCode('_'), '\x1f');
  assert.equal(controlCode('@'), '\x00');
  assert.equal(controlCode(' '), '\x00');
  assert.equal(controlCode('?'), '\x7f');
  assert.equal(controlCode('1'), null);
  assert.equal(controlCode('ab'), null);
});

test('modifiers change one typed character and never a paste or a dictated phrase', () => {
  assert.equal(applyModifiers('c', { ctrl: true }), '\x03');
  assert.equal(applyModifiers('d', { ctrl: true }), '\x04');
  assert.equal(applyModifiers('b', { alt: true }), `${ESC}b`);
  assert.equal(applyModifiers('x', { ctrl: true, alt: true }), `${ESC}\x18`);
  assert.equal(applyModifiers('a', { shift: true }), 'A');
  assert.equal(applyModifiers('\r', { alt: true }), `${ESC}\r`);
  assert.equal(applyModifiers('1', { ctrl: true }), '1');
  assert.equal(applyModifiers('git status', { ctrl: true }), 'git status');
  assert.equal(applyModifiers('', { ctrl: true }), '');
  assert.equal(applyModifiers('q', {}), 'q');
  // One character that is two UTF-16 units is still one character.
  assert.equal(applyModifiers('\u{1F600}', { alt: true }), `${ESC}\u{1F600}`);
});

test('bytes from a keyboard are read back as the key they were', () => {
  assert.deepEqual(decodeKey(`${ESC}[D`), { name: 'left', mods: { ctrl: false, alt: false, shift: false } });
  // Programs such as vim switch the arrows to their other form; same key.
  assert.equal(decodeKey(`${ESC}OA`).name, 'up');
  assert.equal(decodeKey(`${ESC}[H`).name, 'home');
  assert.equal(decodeKey(`${ESC}OF`).name, 'end');
  assert.equal(decodeKey(`${ESC}OP`).name, 'f1');
  assert.equal(decodeKey(`${ESC}[15~`).name, 'f5');
  assert.equal(decodeKey(`${ESC}[3~`).name, 'del');
  assert.equal(decodeKey('\t').name, 'tab');
  assert.equal(decodeKey('\r').name, 'enter');
  assert.equal(decodeKey('\x7f').name, 'backspace');
  assert.equal(decodeKey(ESC).name, 'esc');
  // A key the keyboard already modified keeps what it had.
  assert.deepEqual(decodeKey(`${ESC}[1;2D`), { name: 'left', mods: { ctrl: false, alt: false, shift: true } });
  assert.deepEqual(decodeKey(`${ESC}[5;5~`), { name: 'pgup', mods: { ctrl: true, alt: false, shift: false } });
  assert.deepEqual(decodeKey(`${ESC}[Z`), { name: 'tab', mods: { ctrl: false, alt: false, shift: true } });
  // Every key the deck can encode reads back as itself, plain and modified
  // (a modified F1 to F4 is left out on purpose, see below).
  for (const name of ['up', 'down', 'left', 'right', 'home', 'end', 'pgup', 'pgdn', 'ins', 'del', 'f5', 'f12']) {
    assert.equal(decodeKey(encodeKey(name)).name, name, name);
    const modified = decodeKey(encodeKey(name, { ctrl: true, shift: true }));
    assert.deepEqual(modified, { name, mods: { ctrl: true, alt: false, shift: true } }, name);
  }
});

test('what is not one key is never read as one', () => {
  for (const notAKey of [
    'c', ' ', 'git status', '',
    `${ESC}[200~c${ESC}[201~`, // a bracketed paste
    `${ESC}[200~`, `${ESC}[201~`,
    `${ESC}[I`, `${ESC}[O`, // focus in and out
    `${ESC}[12;40R`, // where the cursor is
    `${ESC}[1;5R`, // also where the cursor is; the same bytes as Ctrl+F3, so not decoded
    `${ESC}[?1;2c`, // what kind of terminal this is
    `${ESC}[<0;10;5M`, // a mouse report
    `${ESC}[D${ESC}[D`, // two keys at once: a paste, not a key
    `${ESC}[99~`, `${ESC}[1;9D`, `${ESC}[1;1D`
  ]) {
    assert.equal(decodeKey(notAKey), null, JSON.stringify(notAKey));
  }
  assert.equal(decodeKey(null), null);
});

test('held modifiers apply to an arrow, Tab or Backspace from the keyboard, and are used by it', () => {
  // Alt then the keyboard's Left: one word back, and Alt is spent.
  assert.deepEqual(modifyTyped(`${ESC}[D`, { alt: true }), { data: `${ESC}[1;3D`, used: true });
  assert.deepEqual(modifyTyped(`${ESC}OD`, { alt: true }, { applicationCursor: true }), { data: `${ESC}[1;3D`, used: true });
  assert.deepEqual(modifyTyped(`${ESC}[C`, { ctrl: true, shift: true }), { data: `${ESC}[1;6C`, used: true });
  // Shift then the keyboard's Tab is Shift+Tab, not a plain Tab.
  assert.deepEqual(modifyTyped('\t', { shift: true }), { data: `${ESC}[Z`, used: true });
  assert.deepEqual(modifyTyped('\x7f', { ctrl: true }), { data: '\x08', used: true });
  assert.deepEqual(modifyTyped('\x7f', { alt: true }), { data: `${ESC}\x7f`, used: true });
  assert.deepEqual(modifyTyped('\r', { alt: true }), { data: `${ESC}\r`, used: true });
  assert.deepEqual(modifyTyped(`${ESC}[15~`, { shift: true }), { data: `${ESC}[15;2~`, used: true });
  assert.deepEqual(modifyTyped(`${ESC}OP`, { ctrl: true }), { data: `${ESC}[1;5P`, used: true });
  // A key the keyboard already modified gains the held modifier as well.
  assert.deepEqual(modifyTyped(`${ESC}[1;2D`, { ctrl: true }), { data: `${ESC}[1;6D`, used: true });
  // One typed character, as before.
  assert.deepEqual(modifyTyped('c', { ctrl: true }), { data: '\x03', used: true });
  assert.deepEqual(modifyTyped(' ', { ctrl: true }), { data: '\x00', used: true });
});

test('a paste, a phrase or the terminal\'s own report passes untouched and uses nothing', () => {
  for (const data of ['git status', `${ESC}[200~c${ESC}[201~`, `${ESC}[12;40R`, `${ESC}[1;5R`, `${ESC}[I`, `${ESC}[D${ESC}[D`]) {
    assert.deepEqual(modifyTyped(data, { ctrl: true, alt: true }), { data, used: false }, JSON.stringify(data));
  }
  assert.deepEqual(modifyTyped('', { ctrl: true }), { data: '', used: false });
});

test('a modifier is on for one key, locks on a second tap, and clears on a third', () => {
  let changes = 0;
  const mods = createModifierState(() => { changes += 1; });
  assert.equal(mods.any(), false);
  mods.cycle('ctrl');
  assert.equal(mods.level('ctrl'), MOD_ARMED);
  assert.deepEqual(mods.active(), { ctrl: true, alt: false, shift: false });
  mods.consume();
  assert.equal(mods.level('ctrl'), MOD_OFF);
  mods.cycle('ctrl'); mods.cycle('ctrl');
  assert.equal(mods.level('ctrl'), MOD_LOCKED);
  mods.consume();
  assert.equal(mods.level('ctrl'), MOD_LOCKED, 'a locked modifier survives a key');
  mods.cycle('alt');
  assert.deepEqual(mods.active(), { ctrl: true, alt: true, shift: false }, 'modifiers combine');
  mods.consume();
  assert.deepEqual(mods.active(), { ctrl: true, alt: false, shift: false });
  mods.cycle('ctrl');
  assert.equal(mods.any(), false);
  mods.cycle('nonsense');
  assert.ok(changes > 0);
});

test('custom key text understands caret, escape, enter, tab and hex', () => {
  assert.equal(parseKeyText('git status\\n'), 'git status\r');
  assert.equal(parseKeyText('^C'), '\x03');
  assert.equal(parseKeyText('^B d'), '\x02 d');
  assert.equal(parseKeyText('\\e:q!\\n'), `${ESC}:q!\r`);
  assert.equal(parseKeyText('a\\tb'), 'a\tb');
  assert.equal(parseKeyText('\\x1b[A'), `${ESC}[A`);
  assert.equal(parseKeyText('2\\^8'), '2^8');
  assert.equal(parseKeyText('c:\\\\temp'), 'c:\\temp');
  assert.equal(parseKeyText('100%'), '100%');
});

test('custom keys are one per line, with comments and junk ignored', () => {
  const keys = parseCustomKeys('# mine\ngs = git status\\n\n\nbroken line\ntmux = ^B\n = nothing\nx =\n');
  assert.deepEqual(keys.map((key) => key.label), ['gs', 'tmux']);
  assert.equal(keys[0].send, 'git status\r');
  assert.equal(keys[1].send, '\x02');
  assert.equal(parseCustomKeys('').length, 0);
  const many = Array.from({ length: 50 }, (_, i) => `k${i} = ${i}`).join('\n');
  assert.equal(parseCustomKeys(many).length, 36);
  assert.equal(parseCustomKeys('averyveryverylonglabel = x')[0].label.length, 12);
});

test('a phone gets ten columns: eight keys, then more-keys and the keyboard', () => {
  const layout = layoutFor(393);
  assert.equal(layout.columns, 10);
  assert.equal(layout.compact, true);
  assert.deepEqual(layout.primary, ['esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right', 'more', 'keyboard']);
  assert.equal(layout.groups.length, GROUPS.length + 1);
  // Every built-in set fills a phone row exactly, so a swipe moves one set.
  for (const group of layout.groups.slice(0, -1)) assert.equal(group.keys.length, 10, group.name);
  assert.deepEqual(layout.groups.at(-1), { name: 'Yours', keys: ['editkeys'] });
  const all = layout.groups.flatMap((group) => group.keys);
  assert.equal(all.filter((id) => /^f\d+$/.test(id)).length, 12, 'all twelve function keys are reachable');
  for (const id of ['paste', 'copy', 'shift', 'shifttab', 'ins', 'del', 'ctrl-c', 'ctrl-d', 'ctrl-z', 'ctrl-r', 'ctrl-j']) {
    assert.ok(all.includes(id), id);
  }
  assert.equal(new Set(all).size, all.length, 'no key appears twice');
  assert.equal(layoutFor(430).columns, 10, 'the largest phone is still ten across');
});

test('a wider screen puts more keys in row one and repeats none of them in row two', () => {
  const layout = layoutFor(820);
  assert.equal(layout.columns, 18);
  assert.equal(layout.compact, false);
  assert.equal(layout.primary.length, 18);
  assert.deepEqual(layout.primary.slice(-2), ['more', 'keyboard']);
  for (const id of ['shift', 'home', 'end', 'pgup', 'pgdn', 'del', 'paste', 'copy']) assert.ok(layout.primary.includes(id), id);
  const strip = layout.groups.flatMap((group) => group.keys);
  assert.equal(new Set(strip).size, strip.length, 'no key appears twice in the strip');
  for (const id of strip) assert.ok(!layout.primary.includes(id), `${id} is not repeated from row one`);
  assert.deepEqual(layout.groups[0], { name: 'Edit', keys: ['shifttab', 'ins'] });
  assert.equal(layoutFor(100).columns, 10, 'never fewer than ten');
  assert.equal(layoutFor(4000).columns, 18, 'never more than eighteen');
  assert.equal(layoutFor(600).columns, 13);
});

test('keys a person made come first, in sets of nine with the edit key on a phone', () => {
  const custom = Array.from({ length: 11 }, (_, i) => ({ label: `k${i}`, send: 'x' }));
  const phone = layoutFor(393, custom);
  assert.deepEqual(phone.groups.slice(0, 2).map((group) => group.name), ['Yours', 'Yours']);
  assert.equal(phone.groups[0].keys.length, 10);
  assert.equal(phone.groups[0].keys.at(-1), 'editkeys');
  assert.deepEqual(phone.groups[1].keys, ['custom-9', 'custom-10', 'editkeys']);
  assert.equal(phone.groups[2].name, 'Edit');
  const tablet = layoutFor(820, custom);
  assert.equal(tablet.groups[0].name, 'Yours');
  assert.equal(tablet.groups[0].keys.length, 12);
  assert.equal(tablet.groups.filter((group) => group.name === 'Yours').length, 1);
});

test('every key named in a layout exists and does exactly one thing', () => {
  const ids = new Set([...PRIMARY, ...CLOSED_ROW, 'more', 'keyboard', 'editkeys', ...GROUPS.flatMap((group) => group.keys)]);
  for (const id of ids) {
    const key = KEYS[id];
    assert.ok(key, `unknown key ${id}`);
    const roles = ['key', 'text', 'send', 'mod', 'action'].filter((role) => key[role] !== undefined);
    assert.equal(roles.length, 1, `${id} has roles ${roles.join(',')}`);
    assert.ok(key.label || key.icon, `${id} has nothing to show`);
    assert.ok(key.title, `${id} has no name for assistive technology`);
  }
  assert.equal(KEYS['ctrl-c'].send, '\x03');
  assert.equal(KEYS['ctrl-j'].send, '\n');
  for (const group of GROUPS) assert.equal(group.keys.length, 10, `${group.name} is ten keys`);
  assert.equal(KEYS.shifttab.send, `${ESC}[Z`);
});

// What xterm hands out: rows, each saying whether it continues the row above.
function fakeBuffer(rows) {
  return {
    length: rows.length,
    getLine: (index) => (rows[index] ? { isWrapped: Boolean(rows[index][1]), translateToString: () => rows[index][0] } : undefined)
  };
}

test('a line the terminal wrapped onto several rows is read back as one line', () => {
  const buffer = fakeBuffer([
    ['$ curl https://example.test/a/very/long/'],
    ['address/that/does/not/fit/on/one/row?wi', true],
    ['th=a-query', true],
    ['done'],
    [''],
    ['echo one two '],   // the space the program wrote at the edge is part of the line
    ['three', true],
    [''],
    ['']
  ]);
  assert.equal(bufferText(buffer), [
    '$ curl https://example.test/a/very/long/address/that/does/not/fit/on/one/row?with=a-query',
    'done',
    '',
    'echo one two three'
  ].join('\n'));
});

test('rows that do not continue stay separate lines, and nothing is not text', () => {
  assert.equal(bufferText(fakeBuffer([['a'], ['b'], ['']])), 'a\nb');
  assert.equal(bufferText(fakeBuffer([])), '');
  assert.equal(bufferText(null), '');
});
