'use strict';

/*
 * The terminal's grid is measured with the font it is drawn in, whenever that
 * font arrives.
 *
 * The terminal library measures the grid when the terminal is opened and again
 * only when its font setting is set to a new value. A web font that was still
 * on its way at that moment left the grid with the stand-in font's line spacing
 * for good (measured 2026-11-29: lines 19px apart and 39 rows, where the font
 * gives 21px and 35 rows), until the next rejoin. About two cold loads in five
 * came out that way.
 *
 * The check loads the page once with its font held back and once without, and
 * expects the same grid both times. Held back, the page without the fix shows
 * the stand-in font's spacing on every load, so the check does not depend on
 * timing for its answer.
 */

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TERMINAL_FIT_PORT || 11414);
const BASE = `http://127.0.0.1:${PORT}`;
const HOLD_FONT_MS = 1500;
const results = { passed: 0, total: 0, failures: [] };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function check(name, run) {
  results.total += 1;
  try {
    const note = await run();
    results.passed += 1;
    console.log(`PASS ${name}${note ? ` (${note})` : ''}`);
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

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) { /* gone */ } }, 8000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

// What the person gets: the grid the page reports, and how far apart its rows
// are drawn.
async function grid(page) {
  return page.evaluate(() => {
    const dims = window.__terminalOne.dimensions();
    const row = document.querySelector('.xterm-rows > div');
    return { cols: dims.cols, rows: dims.rows, pitch: Math.round(row.getBoundingClientRect().height * 10) / 10 };
  });
}

async function openTerminal(browser, holdFont) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  if (holdFont > 0) {
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (/\.(woff2?|ttf|otf)(\?|$)/i.test(request.url())) setTimeout(() => request.continue().catch(() => {}), holdFont);
      else request.continue().catch(() => {});
    });
  }
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('window.__terminalOne && window.__terminalOne.dimensions() && window.__workspace?.ready', { timeout: 30000 });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await wait(700);
  return { page, errors };
}

(async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-terminal-fit-'));
  let app = null;
  let browser = null;
  try {
    app = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), SHELL: '/bin/bash', TOWNMOUSE_STATE_DIR: stateDir },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    await waitHealth();
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });

    // First the held-back load: its font is the one the browser has to fetch.
    const held = await openTerminal(browser, HOLD_FONT_MS);
    try {
      await check('with its web font held back, the terminal is still measured with that font', async () => {
        const behind = await grid(held.page);
        // The font has arrived by now and the page has had time to act on it.
        const ready = await openTerminal(browser, 0);
        try {
          const ahead = await grid(ready.page);
          assert.deepStrictEqual([behind.cols, behind.rows, behind.pitch], [ahead.cols, ahead.rows, ahead.pitch],
            `the grid differs: ${behind.cols}x${behind.rows} with rows ${behind.pitch}px apart when the font was held back, ${ahead.cols}x${ahead.rows} with rows ${ahead.pitch}px apart when it was there`);
          assert(held.errors.length === 0 && ready.errors.length === 0, `page errors: ${[...held.errors, ...ready.errors].join(' | ').slice(0, 200)}`);
          return `${ahead.cols}x${ahead.rows}, rows ${ahead.pitch}px apart both times`;
        } finally {
          await ready.page.close();
        }
      });
    } finally {
      await held.page.close();
    }
  } catch (error) {
    results.total += 1;
    results.failures.push('the test could not run');
    console.error('FAIL terminal fit: the test could not run:', error.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopChild(app);
  }
})();

process.on('exit', () => {
  const failed = results.failures.length;
  console.log(`RESULT passed=${results.passed} total=${results.total} failures=${failed}`);
  process.exitCode = failed ? 1 : 0;
});
