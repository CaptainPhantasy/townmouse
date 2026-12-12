'use strict';
/*
 * The pane surface as the person at the keyboard meets it: each of their panes
 * says in its header what an agent may do, the same control changes it, an
 * agent's ask docks on the pane it is about, and the page finds its feet again
 * when the server restarts underneath it.
 *
 *   node tests/pane-access-ui.test.cjs
 *
 * Starts the app on 127.0.0.1:11376 with a throwaway home and drives the real
 * page in a headless browser. The agent's side is the workspace token, read
 * from the throwaway home. Set PANE_ACCESS_SHOTS to a folder to keep pictures.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PANE_ACCESS_PORT || 11376);
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/panes`;
const SHOTS = process.env.PANE_ACCESS_SHOTS || '';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startApp(home) {
  return spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, PORT: String(PORT), TOWNMOUSE_STATE_DIR: home, SHELL: '/bin/bash' },
    stdio: ['ignore', 'ignore', 'pipe']
  });
}

async function waitHealth() {
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) })).ok) return;
    } catch (_) { /* starting */ }
    await wait(150);
  }
  throw new Error('server did not become healthy');
}

function stop(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) { /* gone */ } resolve(); }, 8000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

// Relative luminance of a CSS rgb() colour, for a contrast floor.
function luminance(color) {
  const channels = (color.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name) });
}

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-pane-access-ui-'));
  let app = startApp(home);
  let browser;
  const errors = [];
  try {
    await waitHealth();
    const token = fs.readFileSync(path.join(home, '.townmouse', 'pane-token'), 'utf8').trim();
    const agent = async (method, route, body) => {
      const response = await fetch(API + route, {
        method,
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), 'X-Townmouse-Token': token },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000)
      });
      return { status: response.status, data: await response.json().catch(() => null) };
    };
    const paneState = async (paneId) => {
      const state = await agent('GET', '/state');
      return state.data.tabs.flatMap((tab) => tab.panes).find((pane) => pane.id === paneId) || null;
    };

    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.pane', { timeout: 20000 });
    await wait(800);

    // ── The control ────────────────────────────────────────────────────────
    await page.click('#menu-button');
    await page.waitForFunction('document.querySelector("#menu-dialog")?.open', { timeout: 5000 });
    await page.click('#menu-add-terminal');
    await page.waitForFunction('document.querySelectorAll(".pane").length === 2', { timeout: 10000 });
    await wait(800);

    const orchestrator = await page.$eval('.pane[data-created-by="agent"]', (pane) => ({
      // The badge is drawn after the kind label, so it is read from the style.
      badge: getComputedStyle(pane.querySelector('.pane-kind'), '::after').content,
      hasControl: Boolean(pane.querySelector('.pane-access-select')),
      access: pane.dataset.agentAccess
    }));
    assert.equal(orchestrator.hasControl, false, 'an agent pane carries its badge, not a grant control');
    assert.equal(orchestrator.access, 'control', 'an agent pane says an agent has control');
    assert.match(orchestrator.badge, /agent/i, 'an agent pane is marked as the agents\'');

    const control = await page.$eval('.pane[data-created-by="human"]', (pane) => {
      const select = pane.querySelector('.pane-access-select');
      const caption = pane.querySelector('.pane-access-label');
      const rect = (element) => { const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }; };
      const header = pane.querySelector('.pane-header');
      const body = pane.querySelector('.pane-body');
      return {
        paneId: pane.dataset.paneId,
        access: pane.dataset.agentAccess,
        name: select && select.getAttribute('aria-label'),
        value: select && select.value,
        options: select ? Array.from(select.options).map((option) => option.textContent) : [],
        caption: caption ? caption.textContent : null,
        captionShown: caption ? getComputedStyle(caption).display !== 'none' : null,
        color: getComputedStyle(select).color,
        background: getComputedStyle(select).backgroundColor,
        insideHeader: header.contains(select),
        bodyTop: rect(body).top,
        headerBottom: rect(header).bottom,
        selectBox: rect(select)
      };
    });
    const paneId = control.paneId;
    assert.equal(control.access, 'private', 'a pane the person opens is Private');
    assert.equal(control.name, 'Agent access', 'the control is named for assistive technology');
    assert.equal(control.caption, 'Agent access', 'the caption names the control in the header');
    assert.equal(control.captionShown, true, 'the caption shows in a wide pane');
    assert.deepEqual(control.options, ['Private', 'View only', 'Allow control'], 'the three levels use the terminal surface\'s words');
    assert.equal(control.value, 'private');
    assert.ok(control.insideHeader, 'the control sits in the pane header');
    assert.ok(contrast(control.color, control.background) >= 4.5, `Private text contrast ${contrast(control.color, control.background).toFixed(2)} on the control`);
    const quiet = contrast(control.color, control.background);
    assert.ok(control.bodyTop >= control.headerBottom - 1, 'the header takes nothing from the pane body');

    // ── Keyboard ───────────────────────────────────────────────────────────
    await page.focus(`[data-pane-id="${paneId}"] .pane-maximize`);
    await page.keyboard.down('Shift');
    await page.keyboard.press('Tab');
    await page.keyboard.up('Shift');
    const reached = await page.evaluate(() => {
      const element = document.activeElement;
      const style = getComputedStyle(element);
      return { isControl: element.classList.contains('pane-access-select'), outline: `${style.outlineStyle} ${style.outlineWidth}`, name: element.getAttribute('aria-label') };
    });
    assert.equal(reached.isControl, true, 'Shift+Tab from the next header control reaches the grant control');
    assert.equal(reached.outline, 'solid 2px', 'focus on the control is a visible 2px ring');
    assert.equal(reached.name, 'Agent access');

    // ── An ask docks on the pane it is about ───────────────────────────────
    const asked = await agent('POST', `/panes/${paneId}/request-access`, { level: 'control', message: 'I need to run the tests in your terminal.' });
    assert.equal(asked.status, 200, 'the agent asks');
    await page.waitForFunction((id) => {
      const ask = document.querySelector(`[data-pane-id="${id}"] .pane-ask`);
      return ask && !ask.hidden;
    }, { timeout: 8000 }, paneId);
    const ask = await page.$eval(`[data-pane-id="${paneId}"]`, (pane) => {
      const strip = pane.querySelector('.pane-ask');
      const rect = (element) => { const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }; };
      return {
        text: strip.innerText.replace(/\s+/g, ' ').trim(),
        buttons: Array.from(strip.querySelectorAll('button')).map((button) => button.textContent),
        primary: strip.querySelector('.btn-primary') && strip.querySelector('.btn-primary').textContent,
        strip: rect(strip),
        header: rect(pane.querySelector('.pane-header')),
        body: rect(pane.querySelector('.pane-body')),
        terminal: rect(pane.querySelector('.terminal-host')),
        access: pane.dataset.agentAccess,
        announced: document.getElementById('sr-status').textContent,
        before: pane.querySelector('.pane-header').compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING
      };
    });
    assert.match(ask.text, /^An agent asks for Allow control\. I need to run the tests in your terminal\./, 'the ask says what is wanted and why');
    assert.deepEqual(ask.buttons, ['Not now', 'View only', 'Allow control'], 'a control ask can be answered with less');
    assert.equal(ask.primary, 'Allow control', 'the answer to the ask is the primary control');
    assert.ok(ask.before, 'the ask comes after the header');
    assert.ok(ask.strip.top >= ask.header.bottom - 1 && ask.body.top >= ask.strip.bottom - 1, 'the ask docks between the header and the body');
    assert.ok(ask.terminal.top >= ask.strip.bottom, 'the ask never covers the live terminal');
    assert.equal(ask.access, 'private', 'an ask grants nothing by itself');
    assert.match(ask.announced, /asks for Allow control/, 'the ask is announced');
    await shot(page, 'desktop-1440x900-ask.png');

    // "Not now" from the keyboard.
    await page.focus(`[data-pane-id="${paneId}"] .pane-ask .btn-quiet`);
    await page.keyboard.press('Enter');
    await page.waitForFunction((id) => document.querySelector(`[data-pane-id="${id}"] .pane-ask`).hidden, { timeout: 8000 }, paneId);
    const afterNotNow = await page.$eval(`[data-pane-id="${paneId}"]`, (pane) => ({ access: pane.dataset.agentAccess, value: pane.querySelector('.pane-access-select').value }));
    assert.deepEqual(afterNotNow, { access: 'private', value: 'private' }, '"not now" leaves the pane Private');
    const tooSoon = await agent('POST', `/panes/${paneId}/request-access`, { level: 'view' });
    assert.equal(tooSoon.status, 409, 'the same pane is not asked about again at once');
    const focusedAfter = await page.evaluate(() => document.activeElement.classList.contains('pane-access-select'));
    assert.equal(focusedAfter, true, 'when the ask goes, focus lands on the control that says what an agent has');

    // ── Answer with less, then use the control itself ──────────────────────
    await page.click('#menu-button');
    await page.waitForFunction('document.querySelector("#menu-dialog")?.open', { timeout: 5000 });
    await page.click('#menu-add-terminal');
    await page.waitForFunction('document.querySelectorAll(".pane").length === 3', { timeout: 10000 });
    await wait(800);
    const secondId = await page.evaluate(() => document.querySelectorAll('.pane[data-created-by="human"]')[1].dataset.paneId);
    const selector = `[data-pane-id="${secondId}"] .pane-access-select`;
    await agent('POST', `/panes/${secondId}/request-access`, { level: 'control', message: 'may I?' });
    await page.waitForFunction((id) => {
      const ask = document.querySelector(`[data-pane-id="${id}"] .pane-ask`);
      return ask && !ask.hidden;
    }, { timeout: 8000 }, secondId);
    const lessButton = await page.$$(`[data-pane-id="${secondId}"] .pane-ask .btn`);
    await lessButton[1].click(); // View only
    await page.waitForFunction((id) => document.querySelector(`[data-pane-id="${id}"]`).dataset.agentAccess === 'view', { timeout: 8000 }, secondId);
    const viewed = await agent('GET', `/panes/${secondId}/text`);
    assert.equal(viewed.status, 200, 'answering "View only" lets the agent read');
    const stillNoWrite = await agent('POST', `/panes/${secondId}/input`, { data: 'echo nope\r' });
    assert.equal(stillNoWrite.status, 403, 'answering "View only" does not let the agent type');
    await wait(400); // the control takes its new tone over 180ms
    const tone = await page.$eval(`[data-pane-id="${secondId}"]`, (pane) => {
      const select = pane.querySelector('.pane-access-select');
      return { value: select.value, color: getComputedStyle(select).color, background: getComputedStyle(select).backgroundColor, border: getComputedStyle(select).borderTopColor };
    });
    assert.equal(tone.value, 'view');
    const grantedTone = contrast(tone.color, tone.background);
    assert.ok(grantedTone >= 4.5, `granted text contrast ${grantedTone.toFixed(2)}`);
    assert.notEqual(tone.color, control.color, 'a pane an agent can reach is marked in a different tone from a Private one');
    await shot(page, 'desktop-1440x900-view-only.png');

    await page.select(selector, 'control');
    await page.waitForFunction((id) => document.querySelector(`[data-pane-id="${id}"]`).dataset.agentAccess === 'control', { timeout: 8000 }, secondId);
    const typed = await agent('POST', `/panes/${secondId}/command`, { command: 'echo FROM_AGENT', waitMs: 300 });
    assert.equal(typed.status, 200, 'choosing Allow control on the page lets the agent drive');
    const noticeGranted = await page.$eval('#notice', (element) => ({ hidden: element.hidden, text: element.textContent }));
    assert.equal(noticeGranted.hidden, false);
    assert.match(noticeGranted.text, /Agents can now control this pane\./, 'the page says what changed');
    await page.select(selector, 'private');
    await page.waitForFunction((id) => document.querySelector(`[data-pane-id="${id}"]`).dataset.agentAccess === 'private', { timeout: 8000 }, secondId);
    await wait(400);
    const revoked = await agent('GET', `/panes/${secondId}/text`);
    assert.equal(revoked.status, 403, 'choosing Private on the page ends the agent\'s access');
    const noticeRevoked = await page.$eval('#notice', (element) => ({ hidden: element.hidden, text: element.textContent }));
    assert.match(noticeRevoked.text, /Sharing revoked/, 'the page says the sharing ended');
    // A poll arriving after a change does not pull the control back.
    await wait(1500);
    assert.equal(await page.$eval(selector, (element) => element.value), 'private');

    // ── Tablet and phone, with a finger ────────────────────────────────────
    await agent('POST', `/panes/${secondId}/request-access`, { level: 'view', message: 'to read the output' });
    for (const viewport of [{ name: 'tablet', width: 820, height: 1180 }, { name: 'phone', width: 393, height: 852 }]) {
      await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await wait(500);
      const measured = await page.evaluate((id) => {
        const pane = document.querySelector(`[data-pane-id="${id}"]`);
        const rect = (element) => { const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, width: box.width, height: box.height }; };
        const select = pane.querySelector('.pane-access-select');
        const strip = pane.querySelector('.pane-ask');
        return {
          coarse: matchMedia('(pointer: coarse)').matches,
          header: rect(pane.querySelector('.pane-header')),
          select: rect(select),
          font: getComputedStyle(select).fontSize,
          captionShown: getComputedStyle(pane.querySelector('.pane-access-label')).display !== 'none',
          title: rect(pane.querySelector('.pane-title')),
          askShown: !strip.hidden,
          askText: strip.innerText.replace(/\s+/g, ' ').trim(),
          buttons: Array.from(strip.querySelectorAll('button')).map((button) => ({ text: button.textContent, ...rect(button) })),
          stripBox: rect(strip),
          body: rect(pane.querySelector('.pane-body')),
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          within: rect(pane).width <= window.innerWidth
        };
      }, secondId);
      assert.equal(measured.overflow, false, `${viewport.name}: no sideways scroll`);
      assert.equal(measured.askShown, true, `${viewport.name}: the ask is showing`);
      assert.ok(measured.stripBox.bottom <= measured.body.top + 1, `${viewport.name}: the ask docks above the body`);
      if (viewport.name === 'phone' || measured.coarse) {
        assert.ok(measured.select.height >= 44, `${viewport.name}: the control is ${measured.select.height} tall, under 44`);
        assert.ok(measured.select.width >= 44, `${viewport.name}: the control is ${measured.select.width} wide, under 44`);
        for (const button of measured.buttons) assert.ok(button.height >= 44, `${viewport.name}: "${button.text}" is ${button.height} tall, under 44`);
      }
      assert.ok(measured.title.width >= 60, `${viewport.name}: the pane title keeps ${Math.round(measured.title.width)}px`);
      if (viewport.name === 'tablet') assert.equal(measured.captionShown, false, 'tablet: the caption gives way to the title in a half-width pane');
      if (viewport.name === 'phone') assert.equal(measured.font, '16px', 'phone: the control does not zoom the page when it takes focus');
      await shot(page, `${viewport.name}-${viewport.width}x${viewport.height}-ask.png`);
    }
    // Leave the ask for the tab-strip check: it waits in a tab the person is not looking at.
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.click('#tabs-button');
    await page.waitForFunction('document.querySelector("#tabs-dialog")?.open', { timeout: 5000 });
    await page.click('#tabs-new-tab');
    await page.waitForFunction('document.querySelectorAll(".tabstrip-item").length === 2', { timeout: 8000 });
    await page.waitForSelector('#empty-add-terminal', { timeout: 8000 });
    await page.click('#empty-add-terminal');
    await page.waitForFunction('document.querySelector("#pane-grid") && !document.querySelector("#pane-grid").hidden', { timeout: 8000 });
    await wait(800);
    const marked = await page.$$eval('.tabstrip-item', (items) => items.map((item) => ({ marked: item.classList.contains('has-ask'), title: item.querySelector('.tabstrip-tab').title, active: item.classList.contains('is-active') })));
    assert.equal(marked.filter((item) => item.marked).length, 1, 'the tab holding a waiting ask is marked');
    assert.match(marked.find((item) => item.marked).title, /an agent is waiting for your answer/);
    await shot(page, 'desktop-1440x900-tab-waiting.png');
    await page.click('.tabstrip-item.has-ask .tabstrip-tab');
    await page.waitForFunction((id) => {
      const ask = document.querySelector(`[data-pane-id="${id}"] .pane-ask`);
      return ask && !ask.hidden;
    }, { timeout: 8000 }, secondId);
    await page.click(`[data-pane-id="${secondId}"] .pane-ask .btn-primary`);
    await page.waitForFunction((id) => document.querySelector(`[data-pane-id="${id}"]`).dataset.agentAccess === 'view', { timeout: 8000 }, secondId);

    // ── The server restarts under the page ─────────────────────────────────
    await page.evaluate(() => { window.__beforeRestart = true; });
    await stop(app);
    app = startApp(home);
    await waitHealth();
    // The page's key and the owner cookie were minted by the last run. The page
    // renews them on its own: one reload, then the panes are back and it is the owner again.
    await page.waitForFunction('document.querySelector(".pane") && window.__panes && window.__panes.state() && window.__panes.state().viewer === "owner"', { timeout: 30000 });
    await wait(600);
    const renewed = await page.evaluate(() => ({ reloaded: window.__beforeRestart === undefined, viewer: window.__panes.state().viewer, controls: document.querySelectorAll('.pane-access-select').length }));
    assert.equal(renewed.reloaded, true, 'the page reloaded once to renew its key');
    assert.equal(renewed.viewer, 'owner');
    assert.ok(renewed.controls >= 2, 'the person\'s panes carry their control again');
    const notice = await page.$eval('#notice', (element) => ({ hidden: element.hidden, text: element.textContent }));
    assert.match(notice.text, /Workspace restarted/, 'the person is told the workspace restarted');
    // And the control still works on the renewed page.
    const thirdId = await page.evaluate(() => document.querySelector('.pane[data-created-by="human"]').dataset.paneId);
    await page.select(`[data-pane-id="${thirdId}"] .pane-access-select`, 'view');
    await page.waitForFunction((id) => document.querySelector(`[data-pane-id="${id}"]`).dataset.agentAccess === 'view', { timeout: 8000 }, thirdId);
    assert.equal((await paneState(thirdId)).agentAccess.level, 'view');

    assert.deepEqual(errors, [], `page errors: ${errors.join(' | ')}`);
    console.log('PASS pane access UI: header control, keyboard, docked ask, answers, touch sizes, tab marker, restart renewal');
    console.log(`RESULT passed=1 total=1 failures=0`);
  } catch (error) {
    const where = String(error.stack || '').split('\n').find((line) => line.includes('pane-access-ui.test.cjs:') && !line.includes('at async'));
    console.error(`FAIL pane access UI: ${error.message}${where ? `\n  at ${where.trim()}` : ''}`);
    console.log('RESULT passed=0 total=1 failures=1');
    process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => {});
    await stop(app);
    fs.rmSync(home, { recursive: true, force: true });
  }
})();
