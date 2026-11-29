'use strict';

/*
 * A browser pane keeps one size whether it is active or not, a pinch and the
 * browser's zoom keys never zoom the workspace, a new browser pane takes the
 * focus with its address box, and the running copy says which version it is.
 *
 * Owner's report of 2026-11-28: "The browser pane zooms when interacted with
 * and throws the entire view off for the application." Before the change, a
 * click squeezed the picture to 89 percent and resized the page inside; a
 * trackpad pinch was cancelled only over the picture; on a phone a finger
 * pinch over a terminal zoomed the page 2.2 times; after "Add browser pane"
 * the typing went to the terminal.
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
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = { passed: 0, total: 0, failures: [] };

async function check(name, run) {
  results.total += 1;
  try {
    await run();
    results.passed += 1;
    console.log(`PASS ${name}`);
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

const VIEW_BOX = `(() => {
  const view = document.querySelector('.pane-browser .browser-view');
  const image = document.querySelector('.pane-browser .browser-image');
  const box = view.getBoundingClientRect();
  const natural = image && image.naturalWidth ? { w: image.naturalWidth, h: image.naturalHeight } : null;
  return {
    w: Math.round(box.width), h: Math.round(box.height),
    // How large the picture is drawn, compared with its own pixels.
    shown: natural ? Math.round(Math.min(box.width / natural.w, box.height / natural.h) * 100) / 100 : null
  };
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
  for (let i = 0; i < 4; i++) { await page.mouse.wheel({ deltaY: -20 }); await wait(20); }
  await page.keyboard.up('Control');
  await wait(150);
}

(async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-pane-stability-'));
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

    await check('the health check says which version is running', async () => {
      const health = await (await fetch(`${BASE}/health`)).json();
      assert.strictEqual(health.version, VERSION, 'health.version must equal the version in package.json');
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.pane-terminal', { timeout: 20000 });
    await wait(600);

    await page.click('#menu-button');
    await page.waitForSelector('#menu-add-browser', { visible: true });
    await wait(300);

    await check('the pane surface says which version is running', async () => {
      const shown = await page.evaluate(() => ({
        menu: document.querySelector('.sheet-version').textContent,
        title: document.title
      }));
      assert.strictEqual(shown.menu, `Townmouse ${VERSION}`);
      assert(shown.title.includes(VERSION), `the window title carries the version (got "${shown.title}")`);
    });

    const scrollRequests = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST' || !/\/browser\/action$/.test(request.url())) return;
      try {
        const body = JSON.parse(request.postData() || '{}');
        if (body.action === 'scroll') scrollRequests.push(body);
      } catch (_) { /* not ours */ }
    });

    await page.click('#menu-add-browser');
    await page.waitForSelector('.pane-browser', { timeout: 10000 });
    await wait(1200);

    await check('a new browser pane is active and its address box has the focus', async () => {
      const state = await page.evaluate(() => {
        const pane = document.querySelector('.pane-browser');
        const input = pane.querySelector('.address-input');
        return { active: pane.classList.contains('is-active'), focused: document.activeElement === input };
      });
      assert(state.active, 'the new pane is active');
      assert(state.focused, 'the address box has the focus');
      await page.keyboard.type('example.test');
      const typed = await page.evaluate(() => document.querySelector('.pane-browser .address-input').value);
      assert(typed.endsWith('example.test'), `typing goes to the address box (it holds "${typed}")`);
      await page.evaluate(() => {
        const input = document.querySelector('.pane-browser .address-input');
        input.value = '';
        input.blur();
      });
    });

    await page.waitForFunction(() => {
      const image = document.querySelector('.pane-browser .browser-image');
      return image && image.complete && image.naturalWidth > 0;
    }, { timeout: 20000 });
    await wait(800);

    await check('a browser pane keeps one size whether it is active or not', async () => {
      const terminal = await center(page, '.pane-terminal .xterm-screen');
      await page.mouse.click(terminal.x, terminal.y);
      await wait(1500);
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
      await wait(100);
      const soon = await page.evaluate(VIEW_BOX);
      await wait(1500);
      const settled = await page.evaluate(VIEW_BOX);
      assert.deepStrictEqual({ box: [inactive.w, inactive.h], shown: inactive.shown }, { box: [soon.w, soon.h], shown: soon.shown },
        `the picture is not squeezed by the click (before ${inactive.w}x${inactive.h} at ${inactive.shown}; 100 ms after ${soon.w}x${soon.h} at ${soon.shown})`);
      assert.deepStrictEqual([inactive.w, inactive.h], [settled.w, settled.h],
        `the page inside is not resized by the click (before ${inactive.w}x${inactive.h}; settled ${settled.w}x${settled.h})`);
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
      for (let i = 0; i < 3; i++) { await page.mouse.wheel({ deltaY: 120 }); await wait(30); }
      await wait(600);
      assert(scrollRequests.length > 0, 'a plain scroll is passed to the page inside');
      scrollRequests.length = 0;
      await pinch(page, view.x, view.y);
      await wait(600);
      assert.strictEqual(scrollRequests.length, 0, 'a pinch is not passed to the page inside as a scroll');
    });

    await check("the browser's zoom keys do not zoom the workspace while the picture has the focus", async () => {
      await page.evaluate(() => {
        window.__zoomKeys = [];
        window.addEventListener('keydown', (event) => {
          if (event.key.length === 1) window.__zoomKeys.push(`${event.metaKey ? 'Cmd' : 'Ctrl'}+${event.key} cancelled=${event.defaultPrevented}`);
        });
        document.querySelector('.pane-browser .browser-image').focus({ preventScroll: true });
      });
      for (const [modifier, key] of [['Meta', 'Equal'], ['Meta', 'Minus'], ['Meta', 'Digit0'], ['Control', 'Equal'], ['Control', 'Minus']]) {
        await page.keyboard.down(modifier);
        await page.keyboard.press(key);
        await page.keyboard.up(modifier);
        await wait(120);
      }
      const seen = await page.evaluate(() => window.__zoomKeys.splice(0));
      assert.deepStrictEqual(seen.length, 5, `five zoom keys were pressed (saw ${JSON.stringify(seen)})`);
      for (const line of seen) assert(line.endsWith('cancelled=true'), line);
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

    const phone = await browser.newPage();
    await phone.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    const cdp = await phone.createCDPSession();
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await phone.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
    await phone.waitForSelector('.pane-terminal', { timeout: 20000 });
    await wait(800);
    await check('on a phone, a finger pinch over a terminal does not zoom the workspace', async () => {
      await phone.goto('data:text/html,<meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;height:2000px;background:%23123">');
      await wait(400);
      await cdp.send('Input.synthesizePinchGesture', { x: 196, y: 420, scaleFactor: 2.2, relativeSpeed: 1200, gestureSourceType: 'touch' });
      await wait(500);
      const control = await phone.evaluate(() => visualViewport.scale);
      assert(control > 1.2, `this browser zooms a plain page by a finger pinch, so the check can run (control scale ${control})`);
      await phone.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
      await phone.waitForSelector('.pane-terminal', { timeout: 20000 });
      await wait(1000);
      const point = await center(phone, '.pane-terminal .xterm-screen');
      await cdp.send('Input.synthesizePinchGesture', { x: Math.round(point.x), y: Math.round(point.y), scaleFactor: 2.2, relativeSpeed: 1200, gestureSourceType: 'touch' });
      await wait(600);
      const scale = await phone.evaluate(() => visualViewport.scale);
      assert.strictEqual(Math.round(scale * 100) / 100, 1, `the workspace stays at scale 1 (got ${scale})`);
    });
    await phone.close();

    const terminal = await browser.newPage();
    await terminal.setViewport({ width: 1440, height: 900 });
    await terminal.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await check('the terminal surface says which version is running', async () => {
      await terminal.waitForFunction(
        (version) => (
          (document.querySelector('.settings-version')?.textContent || '') === `Townmouse ${version}` &&
          document.title.includes(version)
        ),
        { timeout: 20000 }, VERSION
      ).catch((error) => {
        throw new Error(`Settings or the window title never showed "Townmouse ${VERSION}" (${error.message})`);
      });
      const shown = await terminal.evaluate(() => ({
        settings: document.querySelector('.settings-version').textContent,
        title: document.title
      }));
      assert.strictEqual(shown.settings, `Townmouse ${VERSION}`);
      assert(shown.title.startsWith(`Townmouse ${VERSION}`), `the window title starts with the version (got "${shown.title}")`);
    });
    await terminal.close();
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
  console.log(`RESULT passed=${results.passed} total=${results.total} failures=${results.failures.length}`);
  if (results.failures.length) process.exitCode = 1;
})();
