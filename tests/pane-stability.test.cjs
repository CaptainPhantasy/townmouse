'use strict';

/*
 * The browser pane and the keyboard on the pane surface, in a real browser:
 *  - a browser pane keeps one size whether it is active or not, and on a phone
 *    its page is as tall as it was before the address and typing rows existed;
 *  - a pinch and the browser's zoom keys never zoom the workspace, wherever the
 *    pointer or the keyboard is;
 *  - after "Add browser pane" the address box has the keyboard at once and
 *    keeps it, whatever the frames and the server replies do;
 *  - the keyboard stays where the person put it when the panes are rebuilt,
 *    and an open sheet owns it: nothing reaches a terminal behind it;
 *  - the first row of a terminal shows the prompt, not a mark left by a shell
 *    that started wider than the pane;
 *  - the running copy says which version it is, in the heading of Menu and of
 *    Settings, on screen as soon as they open.
 *
 * Owner's report of 2026-11-28: "The browser pane zooms when interacted with
 * and throws the entire view off for the application." Before the change, a
 * click squeezed the picture to about nine tenths of its size, two thirds on a
 * phone, and resized the page inside; a trackpad pinch was cancelled only over
 * the picture; on a phone a finger pinch over a terminal zoomed the page 2.2
 * times; after "Add browser pane" the typing went to the terminal.
 *
 * Every wait is for a state. The few timed waits are marked as observation
 * windows: there the check is that nothing happens for that long.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const VERSION = require(path.join(ROOT, 'package.json')).version;
const PORT = Number(process.env.PANE_STABILITY_PORT || 11411);
const BASE = `http://127.0.0.1:${PORT}`;
// The mark before the first prompt is zsh's; the check that needs it can only
// run where zsh is installed.
const ZSH = fs.existsSync('/bin/zsh') ? '/bin/zsh' : '';
const results = { passed: 0, total: 0, failures: [], notRun: [] };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const notRun = (reason) => ({ notRun: reason });

async function check(name, run) {
  results.total += 1;
  try {
    const outcome = await run();
    // A check that cannot tell anything on this machine says so. It is not a pass.
    if (outcome && outcome.notRun) {
      results.notRun.push(name);
      console.log(`NOT RUN ${name}: ${outcome.notRun}`);
    } else {
      results.passed += 1;
      console.log(`PASS ${name}`);
    }
  } catch (error) {
    results.failures.push(name);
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

// ─── The workspace as an agent reaches it ───────────────────────────────────

// The owner's page signs in with its cookie and is handed two things: the
// workspace token, which is the agents' key, and the page's own key for this
// run of the server. `owner` stands for the page where only it may act.
async function ownerSignIn() {
  const page = await fetch(`${BASE}/panes.html`, { headers: { Accept: 'text/html' } });
  const cookies = typeof page.headers.getSetCookie === 'function' ? page.headers.getSetCookie() : [page.headers.get('set-cookie')];
  const cookie = (cookies || []).filter(Boolean).find((value) => value.startsWith('townmouse_owner='));
  assert(cookie, 'the owner page did not set the owner cookie');
  const response = await fetch(`${BASE}/api/panes/bootstrap`, { headers: { Cookie: cookie.split(';')[0] } });
  assert(response.ok, `the owner bootstrap answered ${response.status}`);
  const payload = await response.json();
  return { token: payload.token, owner: { owner: payload.ownerKey } };
}

// `credential` is the workspace token, or the owner's stand-in from ownerSignIn.
async function api(credential, method, apiPath, body) {
  const key = credential && credential.owner ? 'X-Townmouse-Owner' : 'X-Townmouse-Token';
  const value = credential && credential.owner ? credential.owner : credential;
  const response = await fetch(`${BASE}/api/panes${apiPath}`, {
    method,
    headers: { [key]: value, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  assert(response.ok, `${method} ${apiPath} answered ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

// One tab with one terminal whose shell the server started. Every section
// starts from this, so no section depends on what an earlier one left behind.
// The tabs are closed as the owner: a tab holding one of the owner's panes is
// the owner's to close, not an agent's.
async function freshWorkspace(token, owner) {
  const state = await api(token, 'GET', '/state');
  for (const tab of state.tabs) await api(owner, 'DELETE', `/tabs/${tab.id}`);
  const tab = await api(token, 'POST', '/tabs', {});
  const pane = await api(token, 'POST', `/tabs/${tab.id}/panes`, { kind: 'terminal' });
  return { tab, pane };
}

const terminalOutput = async (token, paneId) => (await api(token, 'GET', `/panes/${paneId}/text`)).text;

async function waitForPrompt(token, paneId) {
  for (let i = 0; i < 100; i++) {
    const text = await terminalOutput(token, paneId);
    if (/[%$#]\s*$/.test(text)) return text;
    await wait(100);
  }
  throw new Error(`the shell in pane ${paneId} showed no prompt`);
}

// Nothing typed may reach a shell: no terminal may show the text.
async function assertNoTerminalShows(token, text, what) {
  const state = await api(token, 'GET', '/state');
  for (const tab of state.tabs) {
    for (const pane of tab.panes) {
      if (pane.kind !== 'terminal') continue;
      const shown = await terminalOutput(token, pane.id);
      assert(!shown.includes(text), `${what} reached a terminal: ${JSON.stringify(shown.slice(-120))}`);
    }
  }
}

// ─── What the page reports ──────────────────────────────────────────────────

const FOCUS_IS = `(() => { const a = document.activeElement; return (a && (a.className || a.tagName) || '').toString().slice(0, 40); })()`;

const VIEW_BOX = `(() => {
  const pane = document.querySelector('.pane-browser');
  const view = pane.querySelector('.browser-view');
  const box = view.getBoundingClientRect();
  const image = pane.querySelector('.browser-image');
  const natural = image && image.naturalWidth ? { w: image.naturalWidth, h: image.naturalHeight } : null;
  const rows = ['.browser-toolbar', '.browser-type-row'].map((name) => pane.querySelector(name).getBoundingClientRect().height);
  return {
    w: Math.round(box.width), h: Math.round(box.height),
    pane: Math.round(pane.getBoundingClientRect().height),
    rows: Math.round(rows[0]) + Math.round(rows[1]),
    // How large the picture is drawn, compared with its own pixels.
    shown: natural ? Math.round(Math.min(box.width / natural.w, box.height / natural.h) * 100) / 100 : null,
    natural
  };
})()`;

// The label that says which version is running: where it sits, whether it is on
// screen before anyone scrolls, and in what colors.
const VERSION_LABEL = (labelSelector, headingSelector, scrollerSelector) => `(() => {
  const label = document.querySelector(${JSON.stringify(labelSelector)});
  if (!label) return null;
  const box = label.getBoundingClientRect();
  const scroller = document.querySelector(${JSON.stringify(scrollerSelector)});
  const frame = scroller.getBoundingClientRect();
  const style = getComputedStyle(label);
  let background = 'rgb(0, 0, 0)';
  for (let el = label; el; el = el.parentElement) {
    const color = getComputedStyle(el).backgroundColor;
    if (color && !/rgba\\(\\d+, \\d+, \\d+, 0\\)$/.test(color)) { background = color; break; }
  }
  return {
    text: label.textContent,
    inHeading: Boolean(label.closest(${JSON.stringify(headingSelector)})),
    scrolled: Math.round(scroller.scrollTop),
    onScreen: box.width > 0 && box.height > 0
      && box.top >= Math.max(0, frame.top) - 0.5 && box.bottom <= Math.min(innerHeight, frame.bottom) + 0.5
      && box.left >= 0 && box.right <= innerWidth,
    color: style.color, background, fontSize: style.fontSize
  };
})()`;
const MENU_VERSION = VERSION_LABEL('#menu-dialog .sheet-version', '#menu-dialog .sheet-header', '#menu-dialog .sheet-inner');
const SETTINGS_VERSION = VERSION_LABEL('#settingsModal .settings-version', '#settingsModal .settings-dock-bar', '#settingsModal .settings-panel');

function luminance(color) {
  const channels = color.match(/[\d.]+/g).slice(0, 3).map((value) => Number(value) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

function assertVersionLabel(shown, where) {
  assert(shown, `${where}: no element says which version is running`);
  assert.strictEqual(shown.text, `Townmouse ${VERSION}`, `${where}: the label reads "${shown.text}"`);
  assert(shown.inHeading, `${where}: the label is not in the heading, where nothing scrolls`);
  assert.strictEqual(shown.scrolled, 0, `${where}: something had scrolled`);
  assert(shown.onScreen, `${where}: the label is not on screen when the sheet opens`);
  const ratio = contrast(shown.color, shown.background);
  assert(ratio >= 4.5, `${where}: the label's contrast is ${ratio.toFixed(2)}:1 (${shown.color} on ${shown.background}), below 4.5:1`);
}

// The new browser pane has opened the address: a picture that is not the blank
// page's has arrived and the box holds the address. Null-safe throughout: a
// wait whose predicate throws before its element exists is never resumed by the
// test library, and times out as if the state never came.
const PANE_LOADED = `(() => {
  const pane = document.querySelector('.pane-browser');
  if (!pane) return false;
  const image = pane.querySelector('.browser-image');
  const address = pane.querySelector('.address-input').value;
  return Boolean(image && image.complete && image.naturalWidth > 0 && address !== '' && !address.endsWith('about:blank'));
})()`;

const FIRST_ROWS = `(() => {
  const term = [...window.__panes.__debug.records.values()].find((r) => r.kind === 'terminal' && r.term);
  if (!term) return null;
  const buffer = term.term.buffer.active;
  const marks = [];
  const texts = [];
  for (let y = 0; y < Math.min(buffer.length, buffer.cursorY + 2); y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    texts.push(line.translateToString(true));
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (cell.isInverse()) marks.push({ y, x, chars: cell.getChars() });
    }
  }
  return { cols: term.term.cols, cursorY: buffer.cursorY, marks, texts };
})()`;

async function center(page, selector) {
  return page.evaluate((target) => {
    const el = document.querySelector(target);
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, selector);
}

// A trackpad pinch, as Chrome reports it: wheel events with Control held.
async function pinch(page, x, y) {
  await page.mouse.move(x, y);
  await page.keyboard.down('Control');
  for (let i = 0; i < 6; i++) await page.mouse.wheel({ deltaY: -20 });
  await page.keyboard.up('Control');
}

const openMenu = async (page) => {
  await page.click('#menu-button');
  await page.waitForSelector('#menu-add-browser', { visible: true });
};
const menuOpen = (page) => page.evaluate(() => document.getElementById('menu-dialog').open);
// The sheet can also be closed by a Space or Enter that presses the control
// that has the keyboard; parts that need it open put it back first.
const ensureMenu = async (page) => {
  if (!(await menuOpen(page))) await page.click('#menu-button');
  await page.waitForSelector('#menu-add-browser', { visible: true });
};
// Every frame that was asked for before now has been delivered.
const framesDelivered = (page) => page.evaluate(() => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(resolve));
}));

(async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-pane-stability-'));
  const app = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), TOWNMOUSE_STATE_DIR: stateDir, ...(ZSH ? { SHELL: ZSH } : {}) },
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
    const { token, owner } = await ownerSignIn();

    await check('the health check says which version is running', async () => {
      const health = await (await fetch(`${BASE}/health`)).json();
      assert.strictEqual(health.version, VERSION, 'health.version must equal the version in package.json');
    });

    // ── Desktop: the browser pane ───────────────────────────────────────────
    await freshWorkspace(token, owner);
    const page = await browser.newPage();
    const inputs = [];
    const scrollRequests = [];
    const navigations = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      if (/\/(input|keys)$/.test(request.url())) inputs.push(request.url());
      if (/\/browser\/action$/.test(request.url())) {
        try {
          const body = JSON.parse(request.postData() || '{}');
          if (body.action === 'scroll') scrollRequests.push(body);
        } catch (_) { /* not ours */ }
      }
    });
    page.on('response', (response) => {
      if (response.request().method() === 'POST' && /\/url$/.test(response.url())) navigations.push(response.status());
    });
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.pane-terminal .xterm-screen', { timeout: 20000 });

    await check('the pane surface says which version is running, in the heading of Menu, on screen when it opens', async () => {
      await openMenu(page);
      await page.waitForFunction(
        (text) => document.querySelector('#menu-dialog .sheet-version')?.textContent === text,
        { timeout: 20000 }, `Townmouse ${VERSION}`
      );
      assertVersionLabel(await page.evaluate(MENU_VERSION), 'Menu');
      assert((await page.title()).includes(VERSION), `the window title carries the version (got "${await page.title()}")`);
    });

    await check('the address typed at once after Add browser pane opens in the pane, and no terminal receives a character', async () => {
      await openMenu(page);
      inputs.length = 0;
      navigations.length = 0;
      // Typed straight after the click, before the new pane exists: opening it
      // takes the server a moment, and what is typed meanwhile must not be lost.
      await page.click('#menu-add-browser');
      await page.keyboard.type(`127.0.0.1:${PORT}/health`);
      await page.keyboard.press('Enter');
      await page.waitForFunction(PANE_LOADED, { timeout: 20000 }).catch(async (error) => {
        const shown = await page.evaluate(() => {
          const pane = document.querySelector('.pane-browser');
          const image = pane && pane.querySelector('.browser-image');
          return {
            pane: Boolean(pane),
            address: pane ? pane.querySelector('.address-input').value : null,
            type: pane ? pane.querySelector('.browser-type-input').value : null,
            picture: image && image.naturalWidth ? `${image.naturalWidth}x${image.naturalHeight}` : null,
            focus: (document.activeElement.className || document.activeElement.tagName).slice(0, 30),
            notice: document.getElementById('notice').textContent
          };
        });
        throw new Error(`the address typed at once did not open in the pane (${error.message}): ${JSON.stringify(shown)}`);
      });
      assert.deepStrictEqual(navigations, [200], 'the address was not opened in the pane');
      assert.strictEqual(inputs.length, 0, 'a request wrote into a terminal');
      await assertNoTerminalShows(token, `127.0.0.1:${PORT}/health`, 'the address');
      assert.strictEqual(await page.$eval('.pane-browser .address-input', (el) => el.value), `http://127.0.0.1:${PORT}/health`);
    });

    await check('a browser pane keeps one size whether it is active or not', async () => {
      await page.waitForFunction(() => {
        const image = document.querySelector('.pane-browser .browser-image');
        return Boolean(image && image.complete && image.naturalWidth > 0);
      }, { timeout: 20000 });
      const terminal = await center(page, '.pane-terminal .xterm-screen');
      await page.mouse.click(terminal.x, terminal.y);
      await page.waitForFunction(() => !document.querySelector('.pane-browser')?.classList.contains('is-active'));
      // Observation window: a picture drawn for a different size would have arrived by now.
      await wait(2500);
      const inactive = await page.evaluate(VIEW_BOX);
      const rows = await page.evaluate(() => ['.browser-toolbar', '.browser-type-row'].map((name) => {
        const el = document.querySelector(`.pane-browser ${name}`);
        return { name, display: getComputedStyle(el).display, height: Math.round(el.getBoundingClientRect().height) };
      }));
      for (const row of rows) {
        assert.notStrictEqual(row.display, 'none', `${row.name} keeps its place in the background`);
        assert(row.height > 0, `${row.name} keeps its place in the background`);
      }
      const view = await center(page, '.pane-browser .browser-view');
      await page.mouse.click(view.x, view.y);
      await page.waitForFunction(() => document.querySelector('.pane-browser')?.classList.contains('is-active'));
      const soon = await page.evaluate(VIEW_BOX);
      // Observation window, as above.
      await wait(2500);
      const settled = await page.evaluate(VIEW_BOX);
      assert.deepStrictEqual({ box: [inactive.w, inactive.h], shown: inactive.shown }, { box: [soon.w, soon.h], shown: soon.shown },
        `the picture is squeezed by the click (before ${inactive.w}x${inactive.h} at ${inactive.shown}; right after ${soon.w}x${soon.h} at ${soon.shown})`);
      assert.deepStrictEqual([inactive.w, inactive.h], [settled.w, settled.h],
        `the page inside is resized by the click (before ${inactive.w}x${inactive.h}; settled ${settled.w}x${settled.h})`);
    });

    await check('a trackpad pinch is cancelled wherever it lands', async () => {
      await page.evaluate(() => {
        window.__pinchEvents = [];
        window.addEventListener('wheel', (event) => { window.__pinchEvents.push(event); }, true);
      });
      for (const [name, selector] of [
        ['the pane title bar', '.pane-browser .pane-header'],
        ['the bottom bar', '#menu-button'],
        ['the terminal pane', '.pane-terminal .xterm-screen'],
        ['the picture', '.pane-browser .browser-view']
      ]) {
        const point = await center(page, selector);
        await page.evaluate(() => { window.__pinchEvents.length = 0; });
        await pinch(page, point.x, point.y);
        const seen = await page.evaluate(() => window.__pinchEvents.map((event) => event.defaultPrevented));
        assert(seen.length > 0, `the pinch over ${name} reached the page`);
        assert(seen.every(Boolean), `the pinch over ${name} is cancelled (${seen.length} events)`);
      }
    });

    await check('scrolling the picture still scrolls the page inside, and a pinch does not', async () => {
      const view = await center(page, '.pane-browser .browser-view');
      scrollRequests.length = 0;
      await page.mouse.move(view.x, view.y);
      for (let i = 0; i < 3; i++) await page.mouse.wheel({ deltaY: 120 });
      for (let i = 0; i < 100 && scrollRequests.length === 0; i++) await wait(50);
      assert(scrollRequests.length > 0, 'a plain scroll is passed to the page inside');
      scrollRequests.length = 0;
      await pinch(page, view.x, view.y);
      // Observation window: the picture queues a scroll for 70 ms before sending it.
      await wait(600);
      assert.strictEqual(scrollRequests.length, 0, 'a pinch is not passed to the page inside as a scroll');
    });

    await check("the browser's zoom keys are cancelled wherever the keyboard is", async () => {
      await page.evaluate(() => {
        window.__zoomKeys = [];
        window.addEventListener('keydown', (event) => {
          // The modifier keys' own keydown is not a zoom key.
          if (['+', '=', '-', '_', '0', 'Add', 'Subtract'].includes(event.key)) window.__zoomKeys.push(event);
        }, true);
      });
      const chords = [['Meta', 'Equal'], ['Meta', 'Minus'], ['Meta', 'Digit0'], ['Control', 'Equal'], ['Control', 'Minus'], ['Control', 'Digit0']];
      let inSheet = false;
      for (const [name, selector] of [
        ['the address box', '.pane-browser .address-input'],
        ['the typing box', '.pane-browser .browser-type-input'],
        ['the picture', '.pane-browser .browser-image'],
        ['the terminal', '.pane-terminal .xterm-screen'],
        ['an open sheet', '#menu-dialog [data-close]']
      ]) {
        if (name === 'an open sheet') {
          await openMenu(page);
          inSheet = true;
        } else {
          if (inSheet) { await page.keyboard.press('Escape'); inSheet = false; }
          if (name === 'the terminal') {
            const point = await center(page, selector);
            await page.mouse.click(point.x, point.y);
          } else {
            await page.evaluate((target) => document.querySelector(target).focus({ preventScroll: true }), selector);
          }
        }
        await page.evaluate(() => { window.__zoomKeys.length = 0; });
        for (const [modifier, key] of chords) {
          await page.keyboard.down(modifier);
          await page.keyboard.press(key);
          await page.keyboard.up(modifier);
        }
        const seen = await page.evaluate(() => window.__zoomKeys.splice(0).map((event) => ({ key: event.key, prevented: event.defaultPrevented, on: (document.activeElement.className || document.activeElement.tagName).slice(0, 24) })));
        assert.strictEqual(seen.length, chords.length, `with the keyboard in ${name}, ${chords.length} zoom chords were pressed (saw ${JSON.stringify(seen)})`);
        for (const event of seen) {
          assert(event.prevented, `with the keyboard in ${name}, ${event.key} is not cancelled`);
        }
      }
      if (inSheet) await page.keyboard.press('Escape');
    });

    await check('a finger may scroll the workspace but not zoom it', async () => {
      const actions = await page.evaluate(() => ['.browser-view', '#menu-button', '.pane-terminal .xterm-screen', 'html'].map((selector) => (
        `${selector}: ${getComputedStyle(document.querySelector(selector)).touchAction}`
      )));
      for (const line of actions) {
        const allowed = line.split(': ')[1];
        // "auto" and "manipulation" both let the browser zoom by a pinch.
        assert(allowed !== 'auto' && !/pinch-zoom|manipulation/.test(allowed), `no element allows a pinch zoom (${line})`);
      }
    });
    await page.close();

    // ── Desktop: the keyboard ───────────────────────────────────────────────
    await freshWorkspace(token, owner);
    const keys = await browser.newPage();
    const keyInputs = [];
    keys.on('request', (request) => {
      if (request.method() === 'POST' && /\/(input|keys)$/.test(request.url())) keyInputs.push(request.url());
    });
    await keys.setViewport({ width: 1440, height: 900 });
    await keys.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
    await keys.waitForSelector('.pane-terminal .xterm-screen', { timeout: 20000 });
    const seeded = (await api(token, 'GET', '/state')).tabs.find((tab) => tab.active).panes[0].id;
    await waitForPrompt(token, seeded);
    await openMenu(keys);
    await keys.click('#menu-add-browser');
    await keys.waitForFunction(() => {
      const pane = document.querySelector('.pane-browser');
      return pane && pane.classList.contains('is-active') && document.activeElement === pane.querySelector('.address-input');
    }, { timeout: 10000 });

    await check('the keyboard stays in the box a person is typing in when the panes are rebuilt', async () => {
      const view = await center(keys, '.pane-browser .browser-view');
      await keys.mouse.click(view.x, view.y);
      await keys.evaluate(() => document.querySelector('.pane-browser .address-input').focus());
      await keys.keyboard.type('half-typed');
      // A change made the way an agent makes one: the grid is rebuilt.
      await api(token, 'POST', `/tabs/${(await api(token, 'GET', '/state')).activeTabId}/panes`, { kind: 'terminal', start: false });
      await keys.waitForFunction(() => document.querySelectorAll('.pane').length === 3, { timeout: 10000 });
      await framesDelivered(keys);
      const state = await keys.evaluate(() => ({
        focused: document.activeElement === document.querySelector('.pane-browser .address-input'),
        value: document.querySelector('.pane-browser .address-input').value,
        typed: document.querySelector('.pane-browser .browser-type-input').value
      }));
      assert(state.focused, 'the rebuild took the keyboard out of the address box');
      assert.strictEqual(state.value, 'half-typed', `the rebuild discarded what was typed (the box holds "${state.value}")`);
      await keys.keyboard.type('-and-more');
      assert.strictEqual(await keys.$eval('.pane-browser .address-input', (el) => el.value), 'half-typed-and-more',
        'typing after the rebuild did not land in the address box');
      assert.strictEqual(await keys.$eval('.pane-browser .browser-type-input', (el) => el.value), '', 'typing after the rebuild went into the page box');
    });

    await check('an open sheet owns the keyboard: typing, inserted text and a paste reach no terminal', async () => {
      // The person was typing in the terminal, then opened Menu.
      const terminal = await center(keys, `.pane[data-pane-id="${seeded}"] .xterm-screen`);
      await keys.mouse.click(terminal.x, terminal.y);
      await openMenu(keys);
      keyInputs.length = 0;
      // Typed at a person's pace.
      await keys.keyboard.type('echo typed with the menu open', { delay: 40 });
      await keys.keyboard.press('Enter');
      // Observation window: a request would have left by now.
      await wait(800);
      await assertNoTerminalShows(token, 'typed with the menu open', 'typed keys');
      assert.strictEqual(keyInputs.length, 0, 'a request wrote into a terminal');
      assert(!/xterm-helper-textarea|address-input|browser-type-input|browser-image/.test(await keys.evaluate(FOCUS_IS)), 'the keyboard is in a pane while a sheet is open');
      // Text the way a tool inserts it, without key events.
      await ensureMenu(keys);
      await keys.keyboard.sendCharacter('echo inserted with the menu open');
      await keys.keyboard.press('Enter');
      // Observation window.
      await wait(800);
      await assertNoTerminalShows(token, 'inserted with the menu open', 'inserted text');
      assert.strictEqual(keyInputs.length, 0, 'a request wrote into a terminal');
      // A paste of a few lines.
      await ensureMenu(keys);
      await keys.evaluate(() => {
        const data = new DataTransfer();
        data.setData('text/plain', 'echo pasted one\necho pasted two\n');
        document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      });
      // Observation window.
      await wait(800);
      await assertNoTerminalShows(token, 'pasted one', 'pasted lines');
      assert.strictEqual(keyInputs.length, 0, 'a request wrote into a terminal');
      assert(await menuOpen(keys), 'the sheet closed');
    });

    await check('the keyboard stays in an open sheet while the workspace changes under it', async () => {
      await ensureMenu(keys);
      const state = await api(token, 'GET', '/state');
      const active = state.tabs.find((tab) => tab.id === state.activeTabId);
      await api(token, 'DELETE', `/panes/${active.panes[active.panes.length - 1].id}`);
      await keys.waitForFunction((count) => document.querySelectorAll('.pane').length < count, { timeout: 10000 }, active.panes.length);
      await framesDelivered(keys);
      assert(await menuOpen(keys), 'the sheet closed');
      assert(await keys.evaluate(() => document.getElementById('menu-dialog').contains(document.activeElement)), 'the keyboard left the sheet');
    });

    await check('Escape closes the sheet and the keyboard goes back to where the person was', async () => {
      await keys.keyboard.press('Escape');
      await keys.waitForFunction(() => !document.getElementById('menu-dialog').open);
      // The sheet's close event follows in a task; the keyboard goes back with it.
      await keys.waitForFunction((id) => {
        const active = document.activeElement;
        return active.classList.contains('xterm-helper-textarea') && Boolean(active.closest(`.pane[data-pane-id="${id}"]`));
      }, { timeout: 3000 }, seeded).catch(async (error) => {
        throw new Error(`after Escape the keyboard is on ${await keys.evaluate(FOCUS_IS)} (${error.message})`);
      });
      await keys.keyboard.type('echo back in the terminal');
      await keys.keyboard.press('Enter');
      for (let i = 0; i < 100; i++) {
        if ((await terminalOutput(token, seeded)).includes('back in the terminal')) return;
        await wait(100);
      }
      assert.fail('typing after Escape did not reach the terminal the person was in');
    });
    await keys.close();

    // ── Desktop, frames delayed: the keyboard after Add browser pane ────────
    await freshWorkspace(token, owner);
    await check('after Add browser pane the address box has the keyboard at once and keeps it, whatever the frames do', async () => {
      const late = await browser.newPage();
      // A late frame is what a hidden or busy window does to a next-frame step.
      await late.evaluateOnNewDocument((ms) => {
        window.requestAnimationFrame = (callback) => setTimeout(() => callback(performance.now()), ms);
      }, 150);
      const lateInputs = [];
      late.on('request', (request) => {
        if (request.method() === 'POST' && /\/(input|keys)$/.test(request.url())) lateInputs.push(request.url());
      });
      await late.setViewport({ width: 1440, height: 900 });
      await late.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
      await late.waitForSelector('.pane-terminal .xterm-screen', { timeout: 20000 });
      await late.evaluate(() => document.getElementById('menu-button').click());
      await late.waitForFunction(() => document.getElementById('menu-dialog').open, { timeout: 5000, polling: 50 });
      await late.evaluate(() => document.getElementById('menu-add-browser').click());
      await late.waitForFunction(() => {
        const pane = document.querySelector('.pane-browser');
        const input = pane && pane.querySelector('.address-input');
        return pane && pane.classList.contains('is-active') && document.activeElement === input;
      }, { timeout: 15000, polling: 20 });
      await framesDelivered(late);
      await framesDelivered(late);
      assert.strictEqual(await late.evaluate(FOCUS_IS), 'address-input', 'a later frame took the keyboard out of the address box');
      await late.keyboard.type(`127.0.0.1:${PORT}/health`);
      await late.keyboard.press('Enter');
      await late.waitForFunction(PANE_LOADED, { timeout: 20000, polling: 100 });
      assert.strictEqual(await late.$eval('.pane-browser .browser-type-input', (el) => el.value), '', 'the address went into the page box');
      assert.strictEqual(lateInputs.length, 0, 'a request wrote into a terminal');
      await late.close();
    });

    // ── Tablet ──────────────────────────────────────────────────────────────
    await freshWorkspace(token, owner);
    await check('the first row of a terminal shows the prompt, not a mark left by a shell that started wider than the pane', async () => {
      if (!ZSH) return notRun('zsh is not installed here, and the mark before the first prompt is zsh\'s');
      const tablet = await browser.newPage();
      // The shell starts at the server's 100 columns. Holding back the viewer's
      // first resize makes sure it prints its first line for that width, as it
      // does when it is faster than the page.
      await tablet.setRequestInterception(true);
      tablet.on('request', (request) => {
        if (/\/api\/panes\/panes\/[^/]+\/resize$/.test(request.url())) setTimeout(() => request.continue().catch(() => {}), 1500);
        else request.continue().catch(() => {});
      });
      await tablet.setViewport({ width: 820, height: 1180 });
      await tablet.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
      await tablet.waitForSelector('.pane-terminal .xterm-screen', { timeout: 20000 });
      await tablet.waitForFunction(() => {
        const term = [...window.__panes.__debug.records.values()].find((r) => r.kind === 'terminal' && r.term);
        if (!term) return false;
        const line = term.term.buffer.active.getLine(0);
        return line && /[%$#]/.test(line.translateToString(true));
      }, { timeout: 20000 });
      // Observation window: the held resize is released after 1.5 s and the shell redraws.
      await wait(3500);
      const shown = await tablet.evaluate(FIRST_ROWS);
      assert(shown, 'no terminal is mounted');
      assert.deepStrictEqual(shown.marks, [], `a mark is left in the first rows (${JSON.stringify(shown.marks)}; rows ${JSON.stringify(shown.texts)})`);
      assert.strictEqual(shown.cursorY, 0, `the prompt is on row ${shown.cursorY}, not the first (rows ${JSON.stringify(shown.texts)})`);
      assert(shown.cols < 100, `this viewer was meant to be narrower than the shell's 100 columns (it shows ${shown.cols})`);
      await tablet.close();
    });

    await check('the pane surface says which version is running, in the heading of Menu, on a tablet', async () => {
      const tablet = await browser.newPage();
      await tablet.setViewport({ width: 820, height: 1180 });
      await tablet.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
      await tablet.waitForSelector('.pane-terminal', { timeout: 20000 });
      await openMenu(tablet);
      await tablet.waitForFunction(
        (text) => document.querySelector('#menu-dialog .sheet-version')?.textContent === text,
        { timeout: 20000 }, `Townmouse ${VERSION}`
      );
      assertVersionLabel(await tablet.evaluate(MENU_VERSION), 'Menu on a tablet');
      await tablet.close();
    });

    // ── Phone ───────────────────────────────────────────────────────────────
    await freshWorkspace(token, owner);
    const phone = await browser.newPage();
    await phone.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    const cdp = await phone.createCDPSession();
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await phone.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
    await phone.waitForSelector('.pane-terminal .xterm-screen', { timeout: 20000 });

    await check('the pane surface says which version is running, in the heading of Menu, on a phone', async () => {
      await phone.tap('#menu-button');
      await phone.waitForSelector('#menu-add-browser', { visible: true });
      await phone.waitForFunction(
        (text) => document.querySelector('#menu-dialog .sheet-version')?.textContent === text,
        { timeout: 20000 }, `Townmouse ${VERSION}`
      );
      assertVersionLabel(await phone.evaluate(MENU_VERSION), 'Menu on a phone');
    });

    await check('on a phone a browser pane shows its page as tall as before the address and typing rows existed', async () => {
      // Before the rows kept their place, a stacked pane was 45dvh tall and its
      // picture filled what was left under the 44 px title bar.
      const paneHeight = Math.floor(0.45 * 852);
      const pictureThen = paneHeight - 44 - 2;
      if (!(await menuOpen(phone))) await phone.tap('#menu-button');
      await phone.waitForSelector('#menu-add-browser', { visible: true });
      await phone.tap('#menu-add-browser');
      await phone.waitForFunction(() => document.querySelector('.pane-browser')?.classList.contains('is-active'), { timeout: 10000 });
      await phone.keyboard.type(`127.0.0.1:${PORT}/health`);
      await phone.keyboard.press('Enter');
      await phone.waitForFunction(PANE_LOADED, { timeout: 20000 });
      const active = await phone.evaluate(VIEW_BOX);
      const header = await phone.evaluate(() => {
        const rect = document.querySelector('.pane-terminal .pane-header').getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      await phone.touchscreen.tap(header.x, header.y);
      await phone.waitForFunction(() => !document.querySelector('.pane-browser')?.classList.contains('is-active'));
      // Observation window: a picture drawn for another size would have arrived by now.
      await wait(2500);
      const inactive = await phone.evaluate(VIEW_BOX);
      assert(active.h >= pictureThen, `with the pane in front, the picture is ${active.h} px tall, less than the ${pictureThen} it was (${active.w}x${active.h})`);
      assert(inactive.h >= pictureThen, `with the pane in the background, the picture is ${inactive.h} px tall, less than the ${pictureThen} it was (${inactive.w}x${inactive.h})`);
      assert(Math.abs(inactive.h - active.h) <= 1, `the picture is ${active.h} px tall in front and ${inactive.h} in the background`);
      assert.strictEqual(inactive.shown, 1, `the picture is shrunk to ${inactive.shown} of its size instead of filling the pane`);
      assert.strictEqual(inactive.natural.h, inactive.h, `the page is drawn ${inactive.natural.w}x${inactive.natural.h} for a ${inactive.w}x${inactive.h} picture`);
      // The pane is taller than a stacked pane by exactly its two rows.
      assert(Math.abs((inactive.pane - paneHeight) - inactive.rows) <= 1,
        `the pane is ${inactive.pane - paneHeight} px taller than a stacked pane, but its two rows are ${inactive.rows} px`);
    });

    await check('on a phone, a finger pinch over a terminal does not zoom the workspace', async () => {
      const pinchAt = async (x, y) => {
        await cdp.send('Input.synthesizePinchGesture', { x: Math.round(x), y: Math.round(y), scaleFactor: 2.2, relativeSpeed: 1200, gestureSourceType: 'touch' });
        // Observation window: the gesture takes this long to be applied.
        await wait(700);
      };
      // Control: this browser must zoom a plain page by an emulated pinch, or
      // nothing below would say anything about the workspace.
      await phone.goto('data:text/html,<meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;height:2000px;background:%23123">');
      await pinchAt(196, 420);
      const control = await phone.evaluate(() => visualViewport.scale);
      if (!(control > 1.2)) return notRun(`this browser did not zoom a plain page by an emulated finger pinch (scale ${control}), so it cannot show whether the workspace would`);
      await phone.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
      await phone.waitForSelector('.pane-terminal .xterm-screen', { timeout: 20000 });
      const point = await center(phone, '.pane-terminal .xterm-screen');
      await pinchAt(point.x, point.y);
      const scale = await phone.evaluate(() => visualViewport.scale);
      assert.strictEqual(Math.round(scale * 100) / 100, 1, `the workspace stays at scale 1 (got ${scale})`);
    });
    await phone.close();

    // ── The terminal surface ────────────────────────────────────────────────
    for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['tablet', { width: 820, height: 1180 }], ['phone', { width: 393, height: 852 }]]) {
      await check(`the terminal surface says which version is running, in the heading of Settings, on screen when it opens (${name})`, async () => {
        const terminal = await browser.newPage();
        await terminal.setViewport(viewport);
        await terminal.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
        // Settings sits inside the Tools dock. Open Tools the way a person does, then Settings.
        await terminal.waitForSelector('#workspace-tools', { timeout: 20000 });
        await terminal.click('#workspace-tools');
        await terminal.waitForFunction(() => document.querySelector('#workspace-drawer')?.open, { timeout: 10000 });
        await terminal.evaluate(() => document.querySelector('#settingsBtn').click());
        await terminal.waitForFunction(
          (version) => (
            document.querySelector('#settingsModal')?.classList.contains('open') &&
            (document.querySelector('#settingsModal .settings-version')?.textContent || '') === `Townmouse ${version}` &&
            document.title.includes(version)
          ),
          { timeout: 20000 }, VERSION
        ).catch((error) => {
          throw new Error(`Settings or the window title never showed "Townmouse ${VERSION}" (${error.message})`);
        });
        assertVersionLabel(await terminal.evaluate(SETTINGS_VERSION), `Settings on a ${name}`);
        const title = await terminal.title();
        assert(title.startsWith(`Townmouse ${VERSION}`), `the window title starts with the version (got "${title}")`);
        await terminal.close();
      });
    }
  } catch (error) {
    results.total += 1;
    results.failures.push('the test could not run');
    console.error('FAIL pane stability: the test could not run:', error.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { app.kill('SIGKILL'); } catch (_) {} }, 4000);
      app.once('exit', () => { clearTimeout(timer); resolve(); });
      try { app.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
    });
    fs.rmSync(stateDir, { recursive: true, force: true });
    if (results.failures.length && stderr) console.error(stderr.slice(-1200));
  }
  console.log(`RESULT passed=${results.passed} total=${results.total} failures=${results.failures.length} notRun=${results.notRun.length}`);
  if (results.failures.length) process.exitCode = 1;
})();
