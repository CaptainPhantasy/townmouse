'use strict';

/*
 * The on-screen keys and the keyboard-aware layout, in a real browser against
 * a real shell.
 *
 * Phone (393 wide):
 *   - the keys are there, ten across, and nothing rearranges itself on a timer
 *   - with the keyboard up, the terminal and its keys fill what can be seen,
 *     including when the browser has slid the visible part down the page
 *   - Ctrl, Alt and Shift on the deck change what the keyboard types next
 *   - function keys, paste and copy reach the shell and the clipboard
 *   - a tap on a key does not take the keyboard away from the terminal
 * Tablet (820 wide): more keys in row one, none repeated in row two.
 * Android tablet (Chrome's own name, touch): the same keys, because the
 *   screen decides and not the browser's name.
 * Desktop (1440 wide, mouse): no on-screen keys at all.
 *
 * The software keyboard is simulated by shrinking window.visualViewport, which
 * is how a phone browser reports it. Set INPUT_DECK_SHOTS=<folder> to keep a
 * picture of each state.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.INPUT_DECK_PORT || 11401);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.INPUT_DECK_SHOTS || '';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ESC = '\x1b';

let passed = 0;
let failed = 0;
let notRun = 0;
/** Thrown by a check that cannot be made on this machine. Neither a pass nor a failure. */
class NotRun extends Error {}

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    if (error instanceof NotRun) {
      notRun += 1;
      console.log(`NOT RUN ${name}: ${error.message}`);
      return;
    }
    failed += 1;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

async function waitHealth() {
  for (let i = 0; i < 120; i++) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch (_) { /* starting */ }
    await wait(150);
  }
  throw new Error('server did not become healthy');
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** Record every byte the page sends to the shell. */
async function recordInput(page) {
  await page.evaluateOnNewDocument(() => {
    window.__sent = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function patched(data) {
      try {
        if (typeof data === 'string') {
          const message = JSON.parse(data);
          if (message && message.type === 'input') window.__sent.push(message.data);
        }
      } catch (_) { /* not ours */ }
      return send.call(this, data);
    };
  });
}

const sent = (page) => page.evaluate(() => window.__sent.slice());
const clearSent = (page) => page.evaluate(() => { window.__sent.length = 0; });
async function sentAfter(page, action) {
  await clearSent(page);
  await action();
  await wait(120);
  return sent(page);
}

/** Make the page see a software keyboard of the given height. */
async function setKeyboard(page, keyboardHeight, offsetTop = 0) {
  await page.evaluate((kb, top) => {
    const vv = window.visualViewport;
    const full = window.innerHeight;
    Object.defineProperty(vv, 'height', { get: () => full - kb, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { get: () => top, configurable: true });
    vv.dispatchEvent(new Event('resize'));
  }, keyboardHeight, offsetTop);
  await wait(350);
}

const layout = (page) => page.evaluate(() => {
  const rect = (selector) => {
    const element = document.querySelector(selector);
    if (!element) return null;
    // Not offsetParent: that is null for a fixed element even when it shows.
    const r = element.getBoundingClientRect();
    if (getComputedStyle(element).display === 'none' || r.height === 0) return null;
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height), width: Math.round(r.width) };
  };
  const vv = window.visualViewport;
  return {
    classes: document.body.className,
    visibleTop: Math.round(vv.offsetTop),
    visibleBottom: Math.round(vv.offsetTop + vv.height),
    header: rect('.terminal-header'),
    nav: rect('.workspace-nav'),
    device: document.body.dataset.device,
    terminal: rect('#terminal'),
    deck: rect('#inputDeck'),
    columns: Number(document.querySelector('#inputDeck')?.dataset.columns || 0),
    rowOne: [...document.querySelectorAll('#inputDeck .deck-row-primary .deck-key')].map((key) => key.dataset.key),
    size: window.__terminalOne.dimensions(),
    focused: Boolean(document.activeElement && document.activeElement.classList.contains('xterm-helper-textarea'))
  };
});

async function tapKey(page, id) {
  const point = await page.evaluate((key) => {
    const button = document.querySelector(`#inputDeck [data-key="${key}"]`);
    if (!button) return null;
    const tape = button.closest('.deck-tape');
    if (tape) {
      // Bring the key's set into view the way a swipe would.
      const start = [...tape.children].filter((child) => child.classList.contains('is-group-start') && child.dataset.group === button.dataset.group)[0];
      tape.scrollLeft = start.offsetLeft - tape.firstElementChild.offsetLeft;
    }
    const r = button.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.height > 0 && r.width > 0 };
  }, id);
  assert(point && point.visible, `key ${id} is not on screen`);
  await wait(60);
  await page.touchscreen.tap(point.x, point.y);
  await wait(80);
}

/** The middle of a key, for a gesture that is more than a tap. */
async function keyPoint(page, id) {
  const point = await page.evaluate((key) => {
    const button = document.querySelector(`#inputDeck [data-key="${key}"]`);
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.height > 0 && r.width > 0 };
  }, id);
  assert(point && point.visible, `key ${id} is not on screen`);
  return point;
}

async function focusTerminal(page) {
  const box = await page.evaluate(() => {
    const r = document.querySelector('#terminal').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.touchscreen.tap(box.x, box.y);
  await page.waitForFunction('document.activeElement && document.activeElement.classList.contains("xterm-helper-textarea")', { timeout: 5000 });
}

async function openPage(browser, viewport, userAgent, { lateFontMs = 0 } = {}) {
  const page = await browser.newPage();
  if (userAgent) await page.setUserAgent(userAgent);
  await page.setViewport(viewport);
  await recordInput(page);
  if (lateFontMs) {
    // Hold the web font back, so it arrives after the terminal's first measurement
    // every time, not only when the network happens to be slow.
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (/fonts\.(googleapis|gstatic)\.com/.test(request.url())) setTimeout(() => request.continue().catch(() => {}), lateFontMs);
      else request.continue().catch(() => {});
    });
  }
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('window.__terminalOne && window.__terminalOne.dimensions() && window.__workspace && window.__workspace.ready', { timeout: 20000 });
  await page.waitForFunction('window.__terminalOne.sessionView().state === "live"', { timeout: 15000 });
  await wait(600);
  return page;
}

(async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-input-deck-'));
  const app = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), TOWNMOUSE_STATE_DIR: stateDir },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  app.stderr.on('data', (chunk) => { stderr += chunk; });
  let browser = null;
  try {
    await waitHealth();
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    await browser.defaultBrowserContext().overridePermissions(BASE, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);

    // ── Phone ────────────────────────────────────────────────────────────────
    // 393 x 659 is what Safari leaves of an iPhone 16 Pro's 393 x 852 screen.
    const phone = await openPage(browser, { width: 393, height: 659, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const atRest = await layout(phone);

    await check('phone: ten keys across, ending with more-keys and the keyboard', async () => {
      assert(atRest.deck, 'the keys are not on screen');
      assert(atRest.header && atRest.nav, 'the header and navigation show while the keyboard is away');
      assert.strictEqual(atRest.columns, 10);
      assert.deepStrictEqual(atRest.rowOne, ['esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right', 'more', 'keyboard']);
      const old = await phone.evaluate(() => document.querySelectorAll('#keybarIphone, #keybarIpad, .kb-key').length);
      assert.strictEqual(old, 0, 'the old key bars are gone');
    });
    await shot(phone, 'phone-keyboard-away');

    await check('phone: nothing rearranges itself while a person reads', async () => {
      await wait(8200);
      const later = await layout(phone);
      assert(later.header, 'the header left on its own');
      assert(later.deck, 'the keys left on their own');
      assert.deepStrictEqual(later.size, atRest.size, 'the terminal changed size with nobody touching it');
    });

    await focusTerminal(phone);
    await setKeyboard(phone, 336);
    const typing = await layout(phone);
    await shot(phone, 'phone-typing');

    await check('phone: with the keyboard up, the terminal and its keys fill what can be seen', async () => {
      assert(/\bkeyboard-open\b/.test(typing.classes) && /\btyping-mode\b/.test(typing.classes), typing.classes);
      assert.strictEqual(typing.header, null, 'the header should give up its room');
      assert.strictEqual(typing.nav, null, 'the navigation should give up its room');
      assert(typing.terminal.top >= typing.visibleTop, 'the terminal starts above the visible screen');
      assert(typing.deck.bottom <= typing.visibleBottom + 1, `the keys end under the keyboard (${typing.deck.bottom} > ${typing.visibleBottom})`);
      assert(typing.terminal.height >= 200, `the terminal has ${typing.terminal.height}px of ${typing.visibleBottom - typing.visibleTop}`);
      assert(typing.size.rows >= 10, `only ${typing.size.rows} rows while typing`);
    });

    await check('phone: still right when the browser slides the visible part down the page', async () => {
      await setKeyboard(phone, 336, 140);
      const slid = await layout(phone);
      assert.strictEqual(slid.visibleTop, 140);
      assert(slid.terminal.top >= 140, `the terminal starts at ${slid.terminal.top}, above the visible top`);
      assert(slid.deck.bottom <= slid.visibleBottom + 1, `the keys end at ${slid.deck.bottom}, under the keyboard at ${slid.visibleBottom}`);
      assert(slid.terminal.height >= 200, `the terminal has ${slid.terminal.height}px`);
      await setKeyboard(phone, 336, 0);
    });

    await check('phone: Ctrl on the deck changes the next typed letter, once', async () => {
      await tapKey(phone, 'ctrl');
      const armed = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
      assert.strictEqual(armed, 'true');
      const first = await sentAfter(phone, () => phone.keyboard.type('u'));
      assert.deepStrictEqual(first, ['\x15'], `Ctrl+U should send 0x15, sent ${JSON.stringify(first)}`);
      const second = await sentAfter(phone, () => phone.keyboard.type('x'));
      assert.deepStrictEqual(second, ['x'], 'Ctrl applies to one key and lets go');
      await sentAfter(phone, () => phone.keyboard.press('Backspace'));
    });

    await check('phone: a second tap locks Ctrl until it is tapped again', async () => {
      await tapKey(phone, 'ctrl');
      await tapKey(phone, 'ctrl');
      const locked = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').classList.contains('is-locked'));
      assert(locked, 'Ctrl should show as locked');
      const both = await sentAfter(phone, async () => { await phone.keyboard.type('a'); await phone.keyboard.type('e'); });
      assert.deepStrictEqual(both, ['\x01', '\x05']);
      await tapKey(phone, 'ctrl');
      const plain = await sentAfter(phone, () => phone.keyboard.type('z'));
      assert.deepStrictEqual(plain, ['z']);
      await sentAfter(phone, () => phone.keyboard.press('Backspace'));
    });

    await check('phone: Alt and Shift combine with the arrow keys', async () => {
      await tapKey(phone, 'alt');
      const word = await sentAfter(phone, () => tapKey(phone, 'left'));
      assert.deepStrictEqual(word, [`${ESC}[1;3D`]);
      const plain = await sentAfter(phone, () => tapKey(phone, 'left'));
      assert.strictEqual(plain.length, 1);
      assert(plain[0] === `${ESC}[D` || plain[0] === `${ESC}OD`, JSON.stringify(plain));
      await tapKey(phone, 'shift');
      const tab = await sentAfter(phone, () => tapKey(phone, 'tab'));
      assert.deepStrictEqual(tab, [`${ESC}[Z`], 'Shift+Tab');
    });

    await check('phone: a held modifier applies to an arrow or Tab from a real keyboard, and that key uses it up', async () => {
      await tapKey(phone, 'alt');
      const word = await sentAfter(phone, () => phone.keyboard.press('ArrowLeft'));
      assert.deepStrictEqual(word, [`${ESC}[1;3D`], `Alt then the keyboard's Left sent ${JSON.stringify(word)}`);
      const alt = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="alt"]').getAttribute('aria-pressed'));
      assert.strictEqual(alt, 'false', 'the arrow should have used Alt up');
      const plain = await sentAfter(phone, () => phone.keyboard.type('x'));
      assert.deepStrictEqual(plain, ['x'], 'the letter after it is plain');
      await sentAfter(phone, () => phone.keyboard.press('Backspace'));
      await tapKey(phone, 'shift');
      const back = await sentAfter(phone, () => phone.keyboard.press('Tab'));
      assert.deepStrictEqual(back, [`${ESC}[Z`], `Shift then the keyboard's Tab sent ${JSON.stringify(back)}`);
    });

    await check('phone: function keys and Ctrl chords are one swipe and one tap away', async () => {
      const f5 = await sentAfter(phone, () => tapKey(phone, 'f5'));
      assert.deepStrictEqual(f5, [`${ESC}[15~`]);
      const f12 = await sentAfter(phone, () => tapKey(phone, 'f12'));
      assert.deepStrictEqual(f12, [`${ESC}[24~`]);
      const clear = await sentAfter(phone, () => tapKey(phone, 'ctrl-u'));
      assert.deepStrictEqual(clear, ['\x15']);
    });

    await check('phone: a tap on a key leaves the keyboard with the terminal', async () => {
      const state = await layout(phone);
      assert(state.focused, 'the terminal lost the keyboard to a key');
    });

    await check('phone: Paste puts the clipboard into the shell', async () => {
      await phone.evaluate(() => navigator.clipboard.writeText('echo deck-$((40+2))'));
      const pasted = await sentAfter(phone, async () => { await tapKey(phone, 'paste'); await wait(300); });
      assert(pasted.join('').includes('echo deck-$((40+2))'), `paste sent ${JSON.stringify(pasted)}`);
      await phone.keyboard.press('Enter');
      await phone.waitForFunction(() => /^deck-42\s*$/m.test(window.__terminalOne.text()), { timeout: 8000 });
    });

    await check('phone: the browser\'s own Paste is not typing, so a held Ctrl leaves it alone', async () => {
      // cat takes its input raw, so a pasted character arrives as itself.
      await phone.keyboard.type('cat');
      await phone.keyboard.press('Enter');
      await wait(500);
      await tapKey(phone, 'ctrl');
      const pasted = await sentAfter(phone, () => phone.evaluate(() => {
        const data = new DataTransfer();
        data.setData('text/plain', 'c');
        document.querySelector('#terminal .xterm-helper-textarea')
          .dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }));
      assert.deepStrictEqual(pasted, ['c'], `a pasted "c" was sent as ${JSON.stringify(pasted)}`);
      const ctrl = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
      assert.strictEqual(ctrl, 'true', 'Ctrl is still waiting for a key');
      const stop = await sentAfter(phone, () => phone.keyboard.type('c'));
      assert.deepStrictEqual(stop, ['\x03'], 'the typed c is Ctrl+C, and it ends cat');
      await wait(300);
    });

    await check('phone: a dictated phrase that grows is never read as a key, not even its last letter', async () => {
      // Dictation and some keyboards send what was said so far, again and
      // again: "cat", then "cats". Only the new end goes to the shell, and that
      // end is part of a phrase: a held Ctrl must not turn the "s" into Ctrl+S.
      await tapKey(phone, 'ctrl');
      const said = await sentAfter(phone, () => phone.evaluate(() => {
        const field = document.querySelector('#terminal .xterm-helper-textarea');
        const say = (text) => field.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true, cancelable: true }));
        field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        say('cat');
        say('cats');
        field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      }));
      assert.deepStrictEqual(said, ['cat', 's'], `"cat" then "cats" was sent as ${JSON.stringify(said)}`);
      const ctrl = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
      assert.strictEqual(ctrl, 'true', 'Ctrl is still waiting for a key');
      // A real key takes it: Ctrl+U, which also clears the line.
      const cleared = await sentAfter(phone, () => phone.keyboard.type('u'));
      assert.deepStrictEqual(cleared, ['\x15'], 'the typed u is Ctrl+U');
      await wait(200);
    });

    await check('phone: a swipe that starts on a key that repeats sends nothing; a tap sends one; a hold repeats', async () => {
      const at = await keyPoint(phone, 'left');
      await tapKey(phone, 'alt');
      // A swipe up from the keys opens the command history. It is not a press.
      const swiped = await sentAfter(phone, async () => {
        await phone.touchscreen.touchStart(at.x, at.y);
        for (const rise of [14, 34, 58, 84]) { await phone.touchscreen.touchMove(at.x, at.y - rise); await wait(16); }
        await phone.touchscreen.touchEnd();
        await wait(250);
      });
      assert.deepStrictEqual(swiped, [], `a swipe from the Left key sent ${JSON.stringify(swiped)}`);
      const alt = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="alt"]').getAttribute('aria-pressed'));
      assert.strictEqual(alt, 'true', 'the swipe used Alt up');
      const tray = await phone.evaluate(() => {
        const element = document.querySelector('.t1-swipe-history-tray');
        const open = Boolean(element && element.classList.contains('open'));
        if (open) element.querySelector('.close-btn').click();
        return open;
      });
      assert.strictEqual(tray, true, 'the swipe should still open the command history');
      await wait(200);
      const tapped = await sentAfter(phone, () => tapKey(phone, 'left'));
      assert.deepStrictEqual(tapped, [`${ESC}[1;3D`], `one tap on Left, with Alt held, sent ${JSON.stringify(tapped)}`);
      const held = await sentAfter(phone, async () => {
        await phone.touchscreen.touchStart(at.x, at.y);
        await wait(900);
        await phone.touchscreen.touchEnd();
        await wait(100);
      });
      assert(held.length >= 4, `holding Left for 0.9s sent ${held.length} keys`);
      assert(held.every((bytes) => bytes === `${ESC}[D`), `the hold sent ${JSON.stringify(held.slice(0, 4))}`);
      // Back to an empty line.
      await phone.keyboard.down('Control'); await phone.keyboard.press('c'); await phone.keyboard.up('Control');
      await wait(200);
    });

    await check('phone: what a tool sends for the person is not typing, so a held Ctrl leaves it alone', async () => {
      await phone.keyboard.type('cat');
      await phone.keyboard.press('Enter');
      await wait(500);
      await tapKey(phone, 'ctrl');
      // The Paste in the Tools drawer, with one letter on the clipboard.
      await phone.evaluate(() => { navigator.clipboard.readText = () => Promise.resolve('c'); });
      try {
        const tool = await sentAfter(phone, async () => {
          await phone.evaluate(() => document.querySelector('button[title="Paste clipboard into terminal"]').click());
          await wait(250);
        });
        assert.deepStrictEqual(tool, ['c'], `the Tools Paste sent ${JSON.stringify(tool)}`);
        // Any other text a feature sends: a snippet, a line from the history.
        const feature = await sentAfter(phone, () => phone.evaluate(() => window.__terminalOne.sendData('c')));
        assert.deepStrictEqual(feature, ['c'], `text sent by a feature went out as ${JSON.stringify(feature)}`);
        const ctrl = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
        assert.strictEqual(ctrl, 'true', 'Ctrl is still waiting for a key');
      } finally {
        await phone.evaluate(() => { delete navigator.clipboard.readText; });
      }
      const stop = await sentAfter(phone, () => phone.keyboard.type('c'));
      assert.deepStrictEqual(stop, ['\x03'], 'the typed c is Ctrl+C, and it ends cat');
      await wait(300);
    });

    await check('phone: Copy shows the terminal text and copies it, a wrapped line as one line', async () => {
      // A line longer than the screen is wide: the terminal wraps it onto rows.
      await phone.keyboard.type("printf 'w%.0s' {1..100}; echo END");
      await phone.keyboard.press('Enter');
      await phone.waitForFunction(() => /w{20}/.test(window.__terminalOne.text()) && /END/.test(window.__terminalOne.text()), { timeout: 8000 });
      await wait(200);
      const size = await phone.evaluate(() => window.__terminalOne.dimensions());
      assert(size.cols < 100, `the terminal is ${size.cols} wide, so the line does not wrap here`);
      await phone.evaluate(() => navigator.clipboard.writeText('nothing yet'));
      await tapKey(phone, 'copy');
      await phone.waitForSelector('.input-deck-overlay .input-deck-text', { timeout: 3000 });
      // The view is for reading and selecting: the keyboard steps aside for it.
      assert.strictEqual((await layout(phone)).focused, false, 'the copy view should put the keyboard away');
      await setKeyboard(phone, 0);
      await shot(phone, 'phone-copy-view');
      const view = await phone.evaluate(() => {
        const r = document.querySelector('.input-deck-overlay').getBoundingClientRect();
        const title = document.querySelector('.input-deck-overlay h2').getBoundingClientRect();
        return { height: Math.round(r.height), titleHeight: Math.round(title.height) };
      });
      assert(view.height >= 600, `the copy view is ${view.height}px tall`);
      assert(view.titleHeight <= 24, `the title wraps (${view.titleHeight}px)`);
      const shown = await phone.evaluate(() => document.querySelector('.input-deck-overlay .input-deck-text').textContent);
      assert(/^deck-42$/m.test(shown), 'the copy view should hold the shell output');
      const pieces = (text) => JSON.stringify(text.split('\n').filter((line) => /^w+/.test(line)).map((line) => line.length));
      assert(/^w{100}END$/m.test(shown), `the 103-character line is shown in pieces: ${pieces(shown)}`);
      await phone.evaluate(() => [...document.querySelectorAll('.input-deck-overlay button')].find((button) => button.textContent === 'Copy all').click());
      await phone.waitForFunction(() => !document.querySelector('.input-deck-overlay'), { timeout: 3000 });
      const clipboard = await phone.evaluate(() => navigator.clipboard.readText());
      assert(/^deck-42$/m.test(clipboard), 'the clipboard should hold the shell output');
      assert(/^w{100}END$/m.test(clipboard), `the 103-character line was copied in pieces: ${pieces(clipboard)}`);
      assert((await layout(phone)).focused, 'the terminal gets the keyboard back when the view closes');
      await setKeyboard(phone, 336);
    });

    await check('phone: a key of your own types what you gave it', async () => {
      await phone.evaluate(() => window.__terminalOne.deck.press('editkeys'));
      await phone.waitForSelector('.input-deck-overlay textarea', { timeout: 3000 });
      await phone.evaluate(() => {
        const field = document.querySelector('.input-deck-overlay textarea');
        field.value = 'gs = git status\\n\nstop = ^C';
        [...document.querySelectorAll('.input-deck-overlay button')].find((button) => button.textContent === 'Save').click();
      });
      await phone.waitForFunction(() => !document.querySelector('.input-deck-overlay'), { timeout: 3000 });
      await focusTerminal(phone);
      await shot(phone, 'phone-your-keys');
      const mine = await sentAfter(phone, () => tapKey(phone, 'custom-1'));
      assert.deepStrictEqual(mine, ['\x03']);
      const first = await phone.evaluate(() => document.querySelector('#inputDeck .deck-tape .deck-key').textContent);
      assert.strictEqual(first, 'gs', 'your keys lead the strip');
    });

    await check('phone: the keyboard key puts the keyboard away and the page comes back', async () => {
      await tapKey(phone, 'keyboard');
      const blurred = await layout(phone);
      assert.strictEqual(blurred.focused, false, 'the terminal should let go of the keyboard');
      await setKeyboard(phone, 0);
      const back = await layout(phone);
      assert(back.header, 'the header should return');
      assert(back.nav, 'the navigation should return');
      assert(!/\btyping-mode\b/.test(back.classes), back.classes);
      const closedRow = await phone.evaluate(() => [...document.querySelectorAll('#inputDeck .deck-row-closed .deck-key')]
        .filter((key) => key.offsetParent !== null).map((key) => key.dataset.key));
      assert.deepStrictEqual(closedRow.slice(0, 6), ['enter', 'space', 'backspace', 'y', 'n', 'q']);
      const enter = await sentAfter(phone, () => tapKey(phone, 'enter'));
      assert.deepStrictEqual(enter, ['\r'], 'Enter works with the keyboard away');
      // Reading gets the room: the strip of extra keys starts closed here and
      // opens with the more-keys key, remembered apart from the typing choice.
      const stripShown = () => phone.evaluate(() => getComputedStyle(document.querySelector('#inputDeck .deck-tape')).display !== 'none');
      assert.strictEqual(await stripShown(), false, 'the strip should start closed with the keyboard away');
      await tapKey(phone, 'more');
      assert.strictEqual(await stripShown(), true, 'more-keys opens the strip');
      const f1 = await sentAfter(phone, () => tapKey(phone, 'f1'));
      assert.deepStrictEqual(f1, [`${ESC}OP`]);
      await tapKey(phone, 'more');
      assert.strictEqual(await stripShown(), false);
    });
    await phone.close();

    // ── Tablet ───────────────────────────────────────────────────────────────
    const tablet = await openPage(browser, { width: 820, height: 1180, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await check('tablet: as many keys as fit in row one, editing keys among them, none repeated below', async () => {
      const state = await layout(tablet);
      assert(state.deck, 'the keys are not on screen');
      // The navigation rail takes part of the width; the keys use what is left.
      const fit = Math.max(10, Math.min(18, Math.floor((state.deck.width - 8) / 45)));
      assert.strictEqual(state.columns, fit);
      assert(state.columns >= 14, `only ${state.columns} keys across on a tablet`);
      const order = ['esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right', 'shift', 'home', 'end', 'pgup', 'pgdn', 'del', 'paste', 'copy'];
      assert.deepStrictEqual(state.rowOne, [...order.slice(0, state.columns - 2), 'more', 'keyboard']);
      for (const id of ['shift', 'home', 'end', 'pgup', 'pgdn']) assert(state.rowOne.includes(id), `${id} should be in row one`);
      const strip = await tablet.evaluate(() => [...document.querySelectorAll('#inputDeck .deck-tape .deck-key')].map((key) => key.dataset.key));
      for (const id of state.rowOne) assert(!strip.includes(id), `${id} is in both rows`);
      assert(strip.includes('f1') && strip.includes('f12') && strip.includes('ctrl-c'));
      for (const id of ['paste', 'copy', 'del']) assert(state.rowOne.includes(id) !== strip.includes(id), `${id} should be in exactly one row`);
      // The strip is closed while the keyboard is away; open it to measure.
      await tapKey(tablet, 'more');
      const widths = await tablet.evaluate(() => {
        const one = document.querySelector('#inputDeck .deck-row-primary .deck-key').getBoundingClientRect().width;
        const two = document.querySelector('#inputDeck .deck-tape .deck-key').getBoundingClientRect().width;
        return [one, two];
      });
      assert(Math.abs(widths[0] - widths[1]) < 0.6, `rows do not line up: ${widths}`);
      await tapKey(tablet, 'more');
    });
    await focusTerminal(tablet);
    await setKeyboard(tablet, 400);
    await check('tablet: the keyboard does not cover the keys, and the page keeps its header', async () => {
      const state = await layout(tablet);
      assert(/\bkeyboard-open\b/.test(state.classes) && !/\btyping-mode\b/.test(state.classes), state.classes);
      assert(state.header, 'a tall screen keeps its header while typing');
      assert(state.deck.bottom <= state.visibleBottom + 1, `the keys end at ${state.deck.bottom}, under the keyboard at ${state.visibleBottom}`);
      const home = await sentAfter(tablet, () => tapKey(tablet, 'home'));
      assert.strictEqual(home.length, 1);
      assert(home[0] === `${ESC}[H` || home[0] === `${ESC}OH`, JSON.stringify(home));
    });
    await shot(tablet, 'tablet-typing');
    await tablet.close();

    // ── A web font that arrives late ─────────────────────────────────────────
    // The terminal counts its rows with whatever font is in place when it opens.
    // On a phone the real font usually lands after that, and its rows are taller.
    // This page measures again when a font finishes loading; TerminalOne did not,
    // and through its tailnet link on 2026-12-12 its terminal was drawn 48px over
    // the first row of keys. This check keeps that from coming back here.
    const lateFont = await openPage(browser, { width: 393, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, undefined, { lateFontMs: 1500 });
    await check('phone: a font that arrives late does not push the terminal over the keys', async () => {
      const arrived = await lateFont.waitForFunction(`document.fonts.check("14px 'JetBrains Mono'")`, { timeout: 12000 }).then(() => true, () => false);
      if (!arrived) throw new NotRun('the web font could not be fetched from this machine, so it cannot arrive late');
      await wait(600);
      await focusTerminal(lateFont);
      await setKeyboard(lateFont, 336);
      await wait(500);
      const seen = await lateFont.evaluate(() => {
        const box = document.querySelector('#terminal').getBoundingClientRect();
        const screen = document.querySelector('#terminal .xterm-screen').getBoundingClientRect();
        const ctrl = document.querySelector('#inputDeck [data-mod="ctrl"]').getBoundingClientRect();
        const hit = document.elementFromPoint(ctrl.x + ctrl.width / 2, ctrl.y + ctrl.height / 2);
        return { box: Math.round(box.bottom), screen: Math.round(screen.bottom), atCtrl: hit ? (hit.dataset.mod || hit.className || hit.tagName) : 'nothing', rows: window.__terminalOne.dimensions().rows };
      });
      assert(seen.screen <= seen.box + 1, `the terminal is drawn down to ${seen.screen}, past its own box at ${seen.box} (${seen.rows} rows)`);
      assert.strictEqual(seen.atCtrl, 'ctrl', `a tap on Ctrl meets "${seen.atCtrl}"`);
      const bytes = await sentAfter(lateFont, async () => {
        const ctrl = await lateFont.$('#inputDeck [data-mod="ctrl"]');
        const r = await ctrl.boundingBox();
        await lateFont.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2);
        await wait(120);
        await lateFont.keyboard.type('c');
      });
      assert.deepStrictEqual(bytes, ['\x03'], `Ctrl then c sent ${JSON.stringify(bytes)}`);
    });
    await shot(lateFont, 'phone-late-font-typing');
    await lateFont.close();

    // ── Android tablet ───────────────────────────────────────────────────────
    // A Galaxy Tab in Chrome: not an iPad by name, but a touch screen all the same.
    const android = await openPage(browser, { width: 600, height: 1005, deviceScaleFactor: 1.33, isMobile: true, hasTouch: true },
      'Mozilla/5.0 (Linux; Android 15; SM-X133) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    await check('android tablet: a touch layout and the same keys, decided by the screen', async () => {
      const state = await layout(android);
      assert.notStrictEqual(state.device, 'desktop', 'an Android tablet is not a desktop');
      assert(state.deck, 'the keys are not on screen');
      assert(state.columns >= 12, `only ${state.columns} keys across`);
      await focusTerminal(android);
      await setKeyboard(android, 380);
      const typing = await layout(android);
      assert(typing.deck.bottom <= typing.visibleBottom + 1, `the keys end at ${typing.deck.bottom}, under the keyboard at ${typing.visibleBottom}`);
      await tapKey(android, 'ctrl');
      const interrupt = await sentAfter(android, () => android.keyboard.type('c'));
      assert.deepStrictEqual(interrupt, ['\x03'], 'Ctrl then c is Ctrl+C');
    });
    await shot(android, 'android-tablet-typing');
    await android.close();

    // ── A paste that arrives late ────────────────────────────────────────────
    // Paste is not instant: the clipboard may ask the person first, and the
    // paste sheet stays open as long as they like. An agent may show one of
    // its own shells, or bring one of its own panes forward, at any moment.
    // What was pasted must never land in a shell the person did not choose.
    // The agent's side is the workspace token, as an agent presents it.
    const token = fs.readFileSync(path.join(os.homedir(), '.townmouse', 'pane-token'), 'utf8').trim();
    const agent = async (method, route, body) => {
      const response = await fetch(BASE + route, {
        method,
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), 'X-Townmouse-Token': token },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000)
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    /** The clipboard answers only when the test lets it. */
    const holdClipboard = async (page) => {
      await page.evaluate(() => {
        window.__releaseClipboard = null;
        navigator.clipboard.readText = () => new Promise((resolve) => { window.__releaseClipboard = resolve; });
      });
    };
    const clipboardAsked = (page) => page.waitForFunction('typeof window.__releaseClipboard === "function"', { timeout: 4000 });

    const late = await openPage(browser, { width: 393, height: 659, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await focusTerminal(late);
    await setKeyboard(late, 336);
    await wait(400);
    await check('phone: a paste that arrives after an agent showed its own shell is not typed into that shell', async () => {
      const theirs = await agent('POST', '/api/sessions', { name: 'agent shell' });
      assert.strictEqual(theirs.status, 200, `the agent could not start a shell: ${theirs.status} ${JSON.stringify(theirs.body)}`);
      try {
        await holdClipboard(late);
        await clearSent(late);
        await tapKey(late, 'paste');
        await clipboardAsked(late);
        const shown = await agent('POST', `/api/sessions/${theirs.body.id}/activate`);
        assert.strictEqual(shown.status, 200, `an agent may show its own shell; the server answered ${shown.status}`);
        await late.waitForFunction((id) => {
          const view = window.__terminalOne.sessionView();
          return view.state === 'live' && view.current && view.current.id === id;
        }, { timeout: 15000 }, theirs.body.id);
        await late.evaluate(() => window.__releaseClipboard('CLIPBOARD-OF-THE-OWNER'));
        await wait(600);
        const went = (await sent(late)).join('');
        assert(!went.includes('CLIPBOARD-OF-THE-OWNER'), `the clipboard was typed into the shell the agent showed: ${JSON.stringify(went)}`);
        const said = await late.evaluate(() => [...document.querySelectorAll('.t1toast')].map((toast) => toast.textContent).join(' | '));
        assert(/Nothing was pasted/.test(said), `the person should be told; the page said: ${said}`);
        // The keyboard left with the terminal it belonged to. The person taps
        // the shell now showing and asks again: with nothing moving, the paste
        // goes where they are.
        await setKeyboard(late, 0);
        await focusTerminal(late);
        await setKeyboard(late, 336);
        await wait(400);
        await late.evaluate(() => { navigator.clipboard.readText = () => Promise.resolve('echo here'); });
        const again = await sentAfter(late, async () => { await tapKey(late, 'paste'); await wait(300); });
        assert(again.join('').includes('echo here'), `a second Paste should arrive; sent ${JSON.stringify(again)}`);
      } finally {
        await agent('DELETE', `/api/sessions/${theirs.body.id}`).catch(() => {});
      }
    });
    await late.close();

    // ── Pane workspace, phone ────────────────────────────────────────────────
    const panes = await browser.newPage();
    await panes.setViewport({ width: 393, height: 659, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const posted = [];
    const postedTo = []; // the same input, with the pane it was sent to
    panes.on('request', (request) => {
      try {
        const match = /\/panes\/([^/]+)\/input$/.exec(new URL(request.url()).pathname);
        if (request.method() !== 'POST' || !match) return;
        const data = JSON.parse(request.postData()).data;
        posted.push(data);
        postedTo.push({ pane: match[1], data });
      } catch (_) { /* not ours */ }
    });
    const postedAfter = async (action) => { posted.length = 0; await action(); await wait(300); return posted.join(''); };
    await panes.goto(BASE + '/panes.html', { waitUntil: 'domcontentloaded' });
    await panes.waitForFunction('window.__panes && window.__panes.state()', { timeout: 20000 });
    // A fresh workspace may already hold a terminal pane; if it is empty, add one.
    const start = await panes.waitForFunction(() => {
      if (document.querySelector('.pane-terminal')) return 'pane';
      const add = document.getElementById('empty-add-terminal');
      return add && add.getBoundingClientRect().height > 0 ? 'empty' : false;
    }, { timeout: 20000 });
    if ((await start.jsonValue()) === 'empty') await panes.click('#empty-add-terminal');
    await panes.waitForFunction('document.querySelector(".pane-terminal .xterm-helper-textarea") && window.__panes.dimensions()', { timeout: 20000 });
    await wait(800);
    const paneLayout = () => panes.evaluate(() => {
      const rect = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const r = element.getBoundingClientRect();
        if (getComputedStyle(element).display === 'none' || r.height === 0) return null;
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
      };
      const vv = window.visualViewport;
      return {
        classes: document.body.className,
        visibleTop: Math.round(vv.offsetTop),
        visibleBottom: Math.round(vv.offsetTop + vv.height),
        app: rect('#panes-app'),
        bar: rect('#pane-bar'),
        deck: rect('#pane-deck'),
        oldBar: rect('#pane-keybar'),
        terminal: rect('.pane-terminal .terminal-host'),
        columns: Number(document.querySelector('#pane-deck')?.dataset.columns || 0),
        size: window.__panes.dimensions()
      };
    });
    const paneTap = async (id) => {
      const point = await panes.evaluate((key) => {
        const button = document.querySelector(`#pane-deck [data-key="${key}"]`);
        if (!button) return null;
        const tape = button.closest('.deck-tape');
        if (tape) {
          const start = [...tape.children].filter((child) => child.classList.contains('is-group-start') && child.dataset.group === button.dataset.group)[0];
          tape.scrollLeft = start.offsetLeft - tape.firstElementChild.offsetLeft;
        }
        const r = button.getBoundingClientRect();
        return r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      }, id);
      assert(point, `pane key ${id} is not on screen`);
      await wait(60);
      await panes.touchscreen.tap(point.x, point.y);
      await wait(80);
    };

    await check('panes, phone: a terminal pane gets the same keys', async () => {
      const state = await paneLayout();
      assert(state.deck, 'the keys are not on screen');
      assert.strictEqual(state.columns, 10);
      assert.strictEqual(state.oldBar, null, 'the page-keys row is for browser panes only');
      assert(state.bar, 'the workspace bar shows while the keyboard is away');
    });
    await shot(panes, 'panes-phone-keyboard-away');

    await check('panes, phone: with the keyboard up, the pane and its keys fill what can be seen', async () => {
      const host = await panes.evaluate(() => {
        const r = document.querySelector('.pane-terminal .terminal-host').getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      await panes.touchscreen.tap(host.x, host.y);
      await panes.waitForFunction('document.activeElement && document.activeElement.classList.contains("xterm-helper-textarea")', { timeout: 5000 });
      await panes.evaluate((kb, top) => {
        const vv = window.visualViewport;
        const full = window.innerHeight;
        Object.defineProperty(vv, 'height', { get: () => full - kb, configurable: true });
        Object.defineProperty(vv, 'offsetTop', { get: () => top, configurable: true });
        vv.dispatchEvent(new Event('resize'));
      }, 336, 140);
      await wait(450);
      const state = await paneLayout();
      await shot(panes, 'panes-phone-typing');
      assert(/\btyping-mode\b/.test(state.classes), state.classes);
      assert.strictEqual(state.bar, null, 'the workspace bar should give up its room');
      assert(state.app.top >= state.visibleTop, `the app starts at ${state.app.top}, above the visible top ${state.visibleTop}`);
      assert(state.deck.bottom <= state.visibleBottom + 1, `the keys end at ${state.deck.bottom}, under the keyboard at ${state.visibleBottom}`);
      assert(state.terminal.height >= 180, `the terminal has ${state.terminal.height}px`);
      assert(state.size.rows >= 9, `only ${state.size.rows} rows while typing`);
    });

    await check('panes, phone: Ctrl applies to typed letters, and function keys reach the shell', async () => {
      await paneTap('ctrl');
      const typed = await postedAfter(() => panes.keyboard.type('u'));
      assert.strictEqual(typed, '\x15', `Ctrl+U should post 0x15, posted ${JSON.stringify(typed)}`);
      const plain = await postedAfter(() => panes.keyboard.type('x'));
      assert.strictEqual(plain, 'x');
      await postedAfter(() => panes.keyboard.press('Backspace'));
      const f5 = await postedAfter(() => paneTap('f5'));
      assert.strictEqual(f5, `${ESC}[15~`);
      await paneTap('alt');
      const word = await postedAfter(() => paneTap('right'));
      assert.strictEqual(word, `${ESC}[1;3C`);
    });
    await check('panes, phone: the browser\'s own Paste is left alone by a held Ctrl', async () => {
      // A clean line, then cat, which takes its input raw.
      await panes.keyboard.down('Control');
      await panes.keyboard.press('c');
      await panes.keyboard.up('Control');
      await wait(300);
      await panes.keyboard.type('cat');
      await panes.keyboard.press('Enter');
      await wait(600);
      await paneTap('ctrl');
      const pasted = await postedAfter(() => panes.evaluate(() => {
        const data = new DataTransfer();
        data.setData('text/plain', 'c');
        document.querySelector('.pane-terminal .xterm-helper-textarea')
          .dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }));
      assert.strictEqual(pasted, 'c', `a pasted "c" was posted as ${JSON.stringify(pasted)}`);
      const stop = await postedAfter(() => panes.keyboard.type('c'));
      assert.strictEqual(stop, '\x03', 'the typed c is Ctrl+C, and it ends cat');
    });

    // The Orchestrator pane is the agents' own. The owner adds a pane, which is
    // Private to agents, and pastes into it.
    const paneIds = async () => panes.evaluate(() => {
      const state = window.__panes.state();
      const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId) || state.tabs[0];
      return { active: state.activePaneId, panes: tab.panes.map((pane) => ({ id: pane.id, kind: pane.kind, createdBy: pane.createdBy })) };
    });
    const paneActive = (id) => panes.waitForFunction((paneId) => window.__panes.state().activePaneId === paneId, { timeout: 10000 }, id);
    const ownerSelects = async (id) => {
      await panes.evaluate((paneId) => {
        document.querySelector(`.pane[data-pane-id="${paneId}"]`).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      }, id);
      await paneActive(id);
      await wait(300);
    };
    /** A tap on a pane's terminal: the pane is chosen and the keyboard goes to it. */
    const ownerTypesIn = async (id) => {
      await ownerSelects(id);
      await panes.evaluate((paneId) => document.querySelector(`.pane[data-pane-id="${paneId}"] .xterm-helper-textarea`).focus(), id);
      await wait(300);
    };
    const agentBringsForward = async (id) => {
      const brought = await agent('POST', '/api/panes/active', { paneId: id });
      assert.strictEqual(brought.status, 200, `an agent may bring its own pane forward; the server answered ${brought.status}`);
      await panes.evaluate(() => window.__panes.refresh());
      await paneActive(id);
    };
    const paneNotice = () => panes.evaluate(() => document.querySelector('#notice').textContent);
    let theirs = null;
    let mine = null;

    await check('panes, phone: a paste that arrives after an agent brought its own pane forward still goes to the owner\'s pane', async () => {
      const before = await paneIds();
      theirs = (before.panes.find((pane) => pane.kind === 'terminal' && pane.createdBy === 'agent') || {}).id;
      assert(theirs, `the workspace should hold a terminal pane of the agents' own; it holds ${JSON.stringify(before.panes)}`);
      await panes.evaluate(() => document.getElementById('menu-add-terminal').click());
      const added = await panes.waitForFunction((known) => {
        const state = window.__panes.state();
        const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId) || state.tabs[0];
        const pane = tab.panes.find((candidate) => candidate.kind === 'terminal' && !known.includes(candidate.id));
        return pane && state.activePaneId === pane.id && window.__panes.dimensions(pane.id) ? pane.id : false;
      }, { timeout: 20000 }, before.panes.map((pane) => pane.id));
      mine = await added.jsonValue();
      await wait(600);

      await holdClipboard(panes);
      postedTo.length = 0;
      await paneTap('paste');
      await clipboardAsked(panes);
      await agentBringsForward(theirs);
      await panes.evaluate(() => window.__releaseClipboard('CLIPBOARD-OF-THE-OWNER'));
      await wait(700);
      const arrived = postedTo.filter((entry) => entry.data.includes('CLIPBOARD-OF-THE-OWNER'));
      assert.deepStrictEqual(arrived.filter((entry) => entry.pane !== mine).map((entry) => (entry.pane === theirs ? "the agent's pane" : 'another pane')), [], 'the clipboard was posted to a pane the owner did not choose');
      assert(arrived.length > 0, 'the agent must not be able to stop the paste either: it belongs in the pane the owner chose');
    });

    await check('panes, phone: text waiting in the paste sheet goes to the owner\'s pane, whatever an agent brought forward meanwhile', async () => {
      assert(theirs && mine, 'the check before this one did not set the panes up');
      await ownerSelects(mine);
      await panes.evaluate(() => { navigator.clipboard.readText = () => Promise.reject(new Error('not allowed')); });
      await paneTap('paste');
      await panes.waitForSelector('.input-deck-overlay textarea.input-deck-field', { timeout: 4000 });
      await panes.evaluate(() => { document.querySelector('.input-deck-overlay textarea.input-deck-field').value = 'TEXT-IN-THE-SHEET'; });
      await agentBringsForward(theirs);
      postedTo.length = 0;
      await panes.evaluate(() => [...document.querySelectorAll('.input-deck-overlay button')].find((button) => button.textContent === 'Send to terminal').click());
      await wait(700);
      const arrived = postedTo.filter((entry) => entry.data.includes('TEXT-IN-THE-SHEET'));
      assert.deepStrictEqual(arrived.filter((entry) => entry.pane !== mine).map((entry) => (entry.pane === theirs ? "the agent's pane" : 'another pane')), [], 'the text was posted to a pane the owner did not choose');
      assert(arrived.length > 0, 'the text belongs in the pane the owner chose');
    });

    await check('panes, phone: left alone, Paste reaches the pane the owner chose and no other', async () => {
      assert(theirs && mine, 'an earlier check did not set the panes up');
      await ownerSelects(mine);
      await panes.evaluate(() => { navigator.clipboard.readText = () => Promise.resolve('echo mine'); });
      postedTo.length = 0;
      await paneTap('paste');
      await wait(700);
      const arrived = postedTo.filter((entry) => entry.data.includes('echo mine'));
      assert(arrived.length > 0, `the paste did not arrive; posted ${JSON.stringify(postedTo)}`);
      assert(arrived.every((entry) => entry.pane === mine), 'the paste went to a pane other than the one chosen');
    });

    await check('panes, phone: the keys and Paste stay with the terminal that has the keyboard when an agent brings its own pane forward', async () => {
      assert(theirs && mine, 'an earlier check did not set the panes up');
      await ownerTypesIn(mine);
      // The agent moves the outline first. The owner's keyboard has not moved.
      await agentBringsForward(theirs);
      await wait(300);
      const where = await panes.evaluate(() => document.activeElement?.closest('.pane')?.dataset.paneId || null);
      assert.strictEqual(where, mine, 'the keyboard should still be in the owner\'s pane');
      postedTo.length = 0;
      await paneTap('f5');
      await wait(400);
      assert(postedTo.length > 0, 'the F5 key posted nothing');
      assert.deepStrictEqual([...new Set(postedTo.map((entry) => (entry.pane === mine ? 'mine' : entry.pane === theirs ? "the agent's" : 'another')))], ['mine'], 'an on-screen key went to a pane other than the one with the keyboard');
      await panes.evaluate(() => { navigator.clipboard.readText = () => Promise.resolve('echo only-mine'); });
      postedTo.length = 0;
      await paneTap('paste');
      await wait(700);
      const arrived = postedTo.filter((entry) => entry.data.includes('echo only-mine'));
      assert(arrived.length > 0, `the paste did not arrive; posted ${JSON.stringify(postedTo)}`);
      assert.deepStrictEqual(arrived.filter((entry) => entry.pane !== mine).map((entry) => (entry.pane === theirs ? "the agent's pane" : 'another pane')), [], 'the clipboard was pasted into a pane the owner was not typing in');
      // A clean line again.
      await panes.keyboard.down('Control'); await panes.keyboard.press('c'); await panes.keyboard.up('Control');
      await wait(300);
    });

    await check('panes, phone: a paste asked for one pane is dropped if the owner has moved to another by the time it arrives', async () => {
      assert(theirs && mine, 'an earlier check did not set the panes up');
      await ownerTypesIn(mine);
      await holdClipboard(panes);
      postedTo.length = 0;
      await paneTap('paste');
      await clipboardAsked(panes);
      await ownerTypesIn(theirs);
      await panes.evaluate(() => window.__releaseClipboard('MEANT-FOR-THE-FIRST-PANE'));
      await wait(700);
      const arrived = postedTo.filter((entry) => entry.data.includes('MEANT-FOR-THE-FIRST-PANE'));
      assert.deepStrictEqual(arrived, [], 'text meant for one pane was pasted after the owner moved on');
      const said = await paneNotice();
      assert(/Nothing was pasted/.test(said), `the person should be told; the page said: ${JSON.stringify(said)}`);
    });

    await check('panes, phone: a long line that wrapped is copied as one line', async () => {
      assert(mine, 'an earlier check did not set the panes up');
      await ownerTypesIn(mine);
      await panes.keyboard.type("printf 'w%.0s' {1..100}; echo END");
      await panes.keyboard.press('Enter');
      await wait(1500);
      await paneTap('copy');
      await panes.waitForSelector('.input-deck-overlay .input-deck-text', { timeout: 4000 });
      const shown = await panes.evaluate(() => document.querySelector('.input-deck-overlay .input-deck-text').textContent);
      await panes.evaluate(() => [...document.querySelectorAll('.input-deck-overlay button')].find((button) => button.textContent === 'Close').click());
      assert(/^w{100}END$/m.test(shown), `the 103-character line came back in pieces: ${JSON.stringify(shown.split('\n').filter((line) => /^w+/.test(line)).map((line) => line.length))}`);
    });

    // ── Pane workspace, a narrow window on a desktop ─────────────────────────
    // No touch screen, but narrow enough that the keys show. Here the page
    // moves the keyboard itself when the panes change, so it must know that
    // the deck's own editor has it.
    const narrow = await browser.newPage();
    await narrow.setViewport({ width: 640, height: 800, deviceScaleFactor: 1 });
    const narrowPosted = [];
    narrow.on('request', (request) => {
      try {
        if (request.method() !== 'POST' || !/\/panes\/[^/]+\/input$/.test(new URL(request.url()).pathname)) return;
        narrowPosted.push(JSON.parse(request.postData()).data);
      } catch (_) { /* not ours */ }
    });
    await narrow.goto(BASE + '/panes.html', { waitUntil: 'domcontentloaded' });
    await narrow.waitForFunction('window.__panes && window.__panes.state()', { timeout: 20000 });
    await narrow.waitForFunction('document.querySelector(".pane-terminal .xterm-helper-textarea") && window.__panes.dimensions()', { timeout: 20000 });
    await wait(600);

    await check('panes, narrow desktop window: a pane added from elsewhere leaves the key editor its keyboard', async () => {
      const before = await narrow.evaluate(() => {
        const deck = document.querySelector('#pane-deck');
        return {
          touch: navigator.maxTouchPoints,
          deck: Boolean(deck && !deck.hidden && getComputedStyle(deck).display !== 'none'),
          panes: document.querySelectorAll('.pane').length
        };
      });
      assert.strictEqual(before.touch, 0, 'this page is meant to have no touch screen');
      assert(before.deck, 'the keys should show in a narrow window');
      await narrow.evaluate(() => document.querySelector('#pane-deck [data-key="editkeys"]').click());
      await narrow.waitForFunction(() => document.activeElement === document.querySelector('.input-deck-overlay textarea'), { timeout: 3000 });
      // Someone else adds a pane: here, the phone page of the same workspace.
      await panes.evaluate(() => document.getElementById('menu-add-terminal').click());
      await narrow.evaluate(() => window.__panes.refresh());
      await narrow.waitForFunction((count) => document.querySelectorAll('.pane').length > count, { timeout: 20000 }, before.panes);
      await wait(700);
      const where = await narrow.evaluate(() => {
        const active = document.activeElement;
        if (active === document.querySelector('.input-deck-overlay textarea')) return 'the key editor';
        return active ? `${active.tagName.toLowerCase()}.${active.className}` : 'nothing';
      });
      assert.strictEqual(where, 'the key editor', `the keyboard went to ${where}`);
      narrowPosted.length = 0;
      await narrow.keyboard.type('zz');
      await wait(300);
      const field = await narrow.evaluate(() => document.querySelector('.input-deck-overlay textarea').value);
      assert(field.endsWith('zz'), `the editor holds ${JSON.stringify(field)}`);
      assert.strictEqual(narrowPosted.join(''), '', 'nothing typed in the editor may reach a shell');
      await narrow.evaluate(() => [...document.querySelectorAll('.input-deck-overlay button')].find((button) => button.textContent === 'Close').click());
    });
    await narrow.close();
    await panes.close();

    // ── Desktop ──────────────────────────────────────────────────────────────
    const desktop = await openPage(browser, { width: 1440, height: 900, deviceScaleFactor: 1 });
    await check('desktop: a mouse and a real keyboard get no on-screen keys', async () => {
      const state = await layout(desktop);
      assert.strictEqual(state.deck, null, 'the keys should not show on a desktop');
      assert(state.terminal.height > 500);
    });
    await shot(desktop, 'desktop');
    await desktop.close();
  } catch (error) {
    failed += 1;
    console.error('FAIL input deck:', error.stack || error.message);
    if (stderr) console.error(stderr.slice(-1200));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { app.kill('SIGKILL'); } catch (_) {} }, 4000);
      app.once('exit', () => { clearTimeout(timer); resolve(); });
      try { app.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
    });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
  console.log(`RESULT passed=${passed} total=${passed + failed} failures=${failed}${notRun ? ` not_run=${notRun}` : ''}`);
  if (failed) process.exitCode = 1;
})();
