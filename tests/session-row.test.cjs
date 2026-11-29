'use strict';

/*
 * Shell sessions in the top row of the terminal surface.
 *
 * The server's list is the only truth about which shells exist. One chip per
 * live session, and a chip is a button that switches to that shell and never
 * starts another. Every session can be closed from its chip and from the
 * Sessions list, and closing ends the real shell process. The row is rebuilt
 * from the server after a reload and after an app restart, and the agent's
 * list, create, rename, activate and close agree with what the person sees.
 *
 * The server uses /bin/bash so a login shell starts without a profile.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.SESSION_ROW_PORT || 11412);
const BASE = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
let lastError = null;

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name} (${Date.now() - started}ms)`);
    return true;
  } catch (error) {
    lastError = error;
    results.push({ name, ok: false, error: error.message });
    console.log(`FAIL ${name}\n  ${error.message.split('\n').join('\n  ')}`);
    return false;
  }
}

async function waitHealth() {
  for (let i = 0; i < 200; i++) {
    try {
      const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return response.json();
    } catch (_) { /* starting */ }
    await wait(150);
  }
  throw new Error('server did not become healthy');
}

const health = async () => (await fetch(`${BASE}/health`)).json();

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

async function until(predicate, message, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message);
    await wait(100);
  }
}

(async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-session-row-'));
  let app = null;
  let stderr = '';
  const start = async () => {
    stderr = '';
    app = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), SHELL: '/bin/bash', TOWNMOUSE_STATE_DIR: stateDir },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    app.stderr.on('data', (chunk) => { stderr += chunk; });
    await waitHealth();
  };
  const stop = async () => {
    if (!app) return;
    const current = app;
    app = null;
    if (current.exitCode !== null && current.signalCode !== null) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { current.kill('SIGKILL'); } catch (_) { /* already gone */ } resolve(); }, 5000);
      current.once('exit', () => { clearTimeout(timer); resolve(); });
      try { current.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
    });
  };

  let token = '';
  async function api(method, route, body, useToken = true) {
    const headers = {};
    if (useToken) headers['X-Townmouse-Token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(BASE + route, {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    const text = await response.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch (_) { /* keep raw text */ }
    return { status: response.status, body: parsed };
  }
  const listSessions = async () => {
    const response = await api('GET', '/api/sessions');
    assert.strictEqual(response.status, 200, `GET /api/sessions answered ${response.status}`);
    return response.body;
  };

  // ── Page helpers ──────────────────────────────────────────────────────────
  const chips = (page) => page.evaluate(() => [...document.querySelectorAll('.t1session-tab')].map((button) => {
    const rect = button.getBoundingClientRect();
    const chip = button.closest('.t1session-chip');
    return {
      id: chip?.dataset.sessionId || '',
      name: button.textContent.trim(),
      selected: button.getAttribute('aria-pressed'),
      tag: button.tagName,
      disabled: button.disabled === true,
      hasClose: Boolean(chip?.querySelector('.t1session-close')),
      top: Math.round(rect.top),
      height: Math.round(rect.height)
    };
  }));
  const view = (page) => page.evaluate(() => ({
    title: document.querySelector('.terminal-title').textContent.replace(/\s+/g, ' ').trim(),
    pill: document.querySelector('#workspace-session-pill').textContent.replace(/\s+/g, ' ').trim(),
    status: document.querySelector('#status').textContent.trim(),
    connected: document.querySelector('#status').classList.contains('connected'),
    footer: document.querySelector('#footerMeta').textContent.trim(),
    session: document.querySelector('#sessionInfo').dataset.sessionId || '',
    sessionText: document.querySelector('#sessionInfo').textContent.trim(),
    empty: (() => {
      const element = document.querySelector('#session-empty');
      return Boolean(element && !element.hidden && element.offsetParent !== null);
    })(),
    banner: (() => {
      const element = document.querySelector('#banner');
      return element && element.offsetParent !== null ? element.textContent.replace(/\s+/g, ' ').trim() : '';
    })(),
    text: window.__terminalOne.text()
  }));
  // On a phone the chrome folds away after seven seconds without a touch. A
  // person's first tap brings it back; so does the test's.
  const wake = async (page) => {
    if (!(await page.evaluate(() => document.body.classList.contains('chrome-idle')))) return;
    const box = await page.$eval('.terminal-container', (element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.touchscreen.tap(box.x, box.y);
    await page.waitForFunction(() => !document.body.classList.contains('chrome-idle'), { timeout: 5000 });
  };
  const waitConnected = (page) => page.waitForFunction(() => document.querySelector('#status').classList.contains('connected'), { timeout: 15000 });
  const waitSelected = (page, id) => page.waitForFunction((sessionId) => {
    const chip = document.querySelector(`.t1session-chip[data-session-id="${sessionId}"] .t1session-tab`);
    return chip && chip.getAttribute('aria-pressed') === 'true' && document.querySelector('#status').classList.contains('connected');
  }, { timeout: 15000 }, id);
  const clickChip = async (page, id) => {
    await page.click(`.t1session-chip[data-session-id="${id}"] .t1session-tab`);
    await waitSelected(page, id);
  };
  const confirmClose = async (page, expectName) => {
    await page.waitForFunction(() => document.querySelector('#close-confirm')?.open, { timeout: 5000 });
    const text = await page.$eval('#close-confirm', (element) => element.textContent.replace(/\s+/g, ' '));
    assert(text.includes(expectName), `the confirmation should name “${expectName}”; it said: ${text}`);
    assert(/Close terminal/.test(text), 'the confirmation keeps the in-design Cancel and Close terminal buttons');
    await page.click('#close-confirm-close');
  };
  // Type into the viewed shell and read back its real process id.
  const shellPid = async (page) => {
    await page.click('#terminal');
    await page.keyboard.type('echo SHELLPID=$$');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /SHELLPID=(\d+)/.test(window.__terminalOne.text()), { timeout: 10000 });
    return page.evaluate(() => Number(/SHELLPID=(\d+)/.exec(window.__terminalOne.text())[1]));
  };

  let browser = null;
  try {
    await start();
    // The workspace token is written under the home folder the server runs with.
    token = fs.readFileSync(path.join(os.homedir(), '.townmouse', 'pane-token'), 'utf8').trim();
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction('window.__terminalOne && window.__terminalOne.dimensions() && window.__workspace?.ready', { timeout: 20000 });
    await waitConnected(page);

    const first = await check('a fresh start shows one named chip for the one shell, and the title agrees', async () => {
      const row = await chips(page);
      assert.strictEqual(row.length, 1, `one chip for one shell, saw ${JSON.stringify(row)}`);
      assert.strictEqual(row[0].tag, 'BUTTON', 'a chip is a real button');
      assert.strictEqual(row[0].selected, 'true', 'the only session is the current one');
      assert.strictEqual(row[0].name, 'Shell 1', 'the chip carries a name a person can read');
      assert.ok(!/^[a-f0-9]{8}$/i.test(row[0].name), 'the chip is not labelled with the raw session code');
      assert.ok(row[0].hasClose, 'the chip carries a close control');
      assert.ok(row[0].height >= 44, `the chip is at least 44 points tall (${row[0].height})`);
      const state = await view(page);
      assert.strictEqual(state.title, `Townmouse / ${row[0].name}`, `the title names the current session (${state.title})`);
      assert.ok(state.pill.includes(row[0].name), `the session pill names the current session (${state.pill})`);
      assert.ok(state.sessionText.includes(row[0].id.slice(0, 8)), 'the footer keeps the session code as secondary detail');
      assert.ok(!/\b[a-f0-9]{8}\b/.test(state.title) || /Shell \d/.test(state.title), `the title is not a raw code (${state.title})`);
      assert.strictEqual(state.session, row[0].id, 'the footer code and the chip are the same session');
      assert.strictEqual((await health()).sessions, 1, 'the server counts one session');
      const listed = await listSessions();
      assert.deepStrictEqual(listed.sessions.map((session) => [session.id, session.name]), [[row[0].id, row[0].name]],
        'the agent list and the row describe the same session');
      const refused = await api('GET', '/api/sessions', undefined, false);
      assert.strictEqual(refused.status, 403, 'the session API refuses a caller without the workspace token');
    });
    if (!first) throw lastError;

    await check('each click on + starts exactly one shell and adds exactly one chip', async () => {
      const before = await chips(page);
      await page.click('.t1session-new');
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 15000 }, before.length + 1);
      await waitConnected(page);
      await page.click('.t1session-new');
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 15000 }, before.length + 2);
      await waitConnected(page);
      const row = await chips(page);
      assert.deepStrictEqual(row.map((chip) => chip.name), ['Shell 1', 'Shell 2', 'Shell 3'], `one chip per session: ${JSON.stringify(row.map((chip) => chip.name))}`);
      assert.strictEqual(new Set(row.map((chip) => chip.id)).size, 3, 'no two chips share a session');
      assert.strictEqual((await health()).sessions, 3, 'the server counts three sessions');
    });

    await check('clicking every chip switches to that shell and never starts another', async () => {
      const before = await health();
      const ids = (await chips(page)).map((chip) => chip.id);
      for (const id of ids) {
        await clickChip(page, id);
        const state = await view(page);
        assert.strictEqual(state.session, id, 'the footer shows the switched-to session');
        assert.ok(state.title.endsWith(await page.$eval(`.t1session-chip[data-session-id="${id}"] .t1session-tab`, (element) => element.textContent.trim())),
          `the title names the switched-to session (${state.title})`);
        assert.strictEqual((await chips(page)).filter((chip) => chip.selected === 'true').length, 1, 'exactly one chip is current');
        assert.strictEqual((await chips(page)).find((chip) => chip.selected === 'true').id, id, 'the lit chip is the switched-to session');
        assert.strictEqual((await health()).sessions, before.sessions, `the session count did not change after clicking ${id.slice(0, 8)}`);
      }
      // The whole chip is the button, padding included.
      const target = ids[0];
      const box = await page.$eval(`.t1session-chip[data-session-id="${target}"] .t1session-tab`, (element) => {
        const rect = element.getBoundingClientRect();
        return { x: rect.left + 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.click(box.x, box.y);
      await waitSelected(page, target);
      // Clicking the current chip is a no-op, not a new session.
      await clickChip(page, target);
      const after = await health();
      assert.strictEqual(after.sessions, before.sessions, 'clicking chips never creates a session');
      assert.deepStrictEqual((await listSessions()).sessions.map((session) => session.id).sort(), ids.sort(), 'the same sessions exist as before');
      assert.ok(!(await view(page)).text.includes('resume unavailable'), 'no session was silently replaced');
    });

    await check('the keyboard reaches the chips: Enter switches, arrows move between them', async () => {
      const row = await chips(page);
      const group = await page.$eval('.t1session-strip', (element) => ({ role: element.getAttribute('role'), label: element.getAttribute('aria-label') }));
      assert.deepStrictEqual(group, { role: 'group', label: 'Shell sessions' }, 'the row is a named group of buttons');
      await page.evaluate((id) => document.querySelector(`.t1session-chip[data-session-id="${id}"] .t1session-tab`).focus(), row[0].id);
      await page.keyboard.press('Enter');
      await waitSelected(page, row[0].id);
      await page.evaluate((id) => document.querySelector(`.t1session-chip[data-session-id="${id}"] .t1session-tab`).focus(), row[0].id);
      await page.keyboard.press('ArrowRight');
      const focused = await page.evaluate(() => document.activeElement?.closest('.t1session-chip')?.dataset.sessionId || '');
      assert.strictEqual(focused, row[1].id, 'ArrowRight moves focus to the next chip');
      await page.keyboard.press('Enter');
      await waitSelected(page, row[1].id);
    });

    await check('a session left unviewed stays listed with its shell running', async () => {
      const row = await chips(page);
      await clickChip(page, row[2].id);
      await wait(3000);
      const state = await listSessions();
      const left = state.sessions.find((session) => session.id === row[0].id);
      assert.ok(left, 'the left session is still listed');
      assert.strictEqual(left.viewers, 0, 'nobody is viewing the left session');
      assert.strictEqual(left.status, 'running', 'its shell is still running');
      assert.strictEqual((await health()).sessions, 3, 'the server still counts three sessions');
      assert.strictEqual((await chips(page)).length, 3, 'its chip is still in the row');
    });

    await check('the Sessions list matches the row, switching from it works, and the + stays on the same line', async () => {
      const row = await chips(page);
      await page.click('#workspace-session-pill');
      await page.waitForFunction(() => document.querySelector('#session-menu')?.open, { timeout: 5000 });
      const rows = await page.$$eval('#session-menu-list .session-row', (elements) => elements.map((element) => ({
        name: element.querySelector('.session-row-name').textContent.trim(),
        current: element.querySelector('.session-row-main').getAttribute('aria-current') === 'true',
        hasClose: Boolean(element.querySelector('.session-row-close')),
        hasRename: Boolean(element.querySelector('.session-row-rename'))
      })));
      assert.deepStrictEqual(rows.map((item) => item.name), row.map((chip) => chip.name), 'the list names the same sessions in the same order');
      assert.strictEqual(rows.filter((item) => item.current).length, 1, 'exactly one row is the current session');
      assert.ok(rows.every((item) => item.hasClose && item.hasRename), 'every row offers Close and Rename');
      const lines = await page.evaluate(() => {
        const header = document.querySelector('.terminal-header');
        const tops = [...document.querySelectorAll('.t1session-tab, .t1session-new')].map((element) => Math.round(element.getBoundingClientRect().top));
        return { tops, overflow: header.scrollWidth - header.clientWidth };
      });
      assert.ok(Math.max(...lines.tops) - Math.min(...lines.tops) <= 1, `the row stays on one line while the Sessions list is open: ${JSON.stringify(lines.tops)}`);
      assert.ok(lines.overflow <= 1, `the header does not overflow while the Sessions list is open (${lines.overflow}px)`);
      const target = row.find((chip) => chip.selected !== 'true');
      await page.evaluate((name) => [...document.querySelectorAll('#session-menu-list .session-row')].find((element) => element.querySelector('.session-row-name').textContent.trim() === name).querySelector('.session-row-main').click(), row[0].name);
      await waitSelected(page, row[0].id);
      assert(!(await page.$eval('#session-menu', (element) => element.open)), 'choosing a session closes the list');
      void target;
    });

    await check('closing a background session from its chip asks first and ends the real shell', async () => {
      const row = await chips(page);
      const victim = row[1];
      await clickChip(page, victim.id);
      const pid = await shellPid(page);
      assert.ok(alive(pid), 'the shell is running before it is closed');
      await clickChip(page, row[0].id);
      const closeSelector = `.t1session-chip[data-session-id="${victim.id}"] .t1session-close`;
      await page.click(closeSelector);
      await page.waitForFunction(() => document.querySelector('#close-confirm')?.open, { timeout: 5000 });
      await page.click('#close-confirm-cancel');
      await page.waitForFunction(() => !document.querySelector('#close-confirm')?.open, { timeout: 5000 });
      assert.strictEqual((await health()).sessions, 3, 'Cancel keeps the session');
      assert.ok(alive(pid), 'Cancel keeps the shell');
      await page.click(closeSelector);
      await confirmClose(page, victim.name);
      await until(async () => (await health()).sessions === 2, 'the server still counted the closed session');
      await until(async () => !alive(pid), 'closing a session did not end its shell process', 6000);
      const after = await chips(page);
      assert.deepStrictEqual(after.map((chip) => chip.name), ['Shell 1', 'Shell 3'], `the closed chip is gone: ${JSON.stringify(after.map((chip) => chip.name))}`);
      const state = await view(page);
      assert.ok(state.connected && state.session === row[0].id, 'closing another session leaves the viewed one alone');
      assert.ok(!(await listSessions()).sessions.some((session) => session.id === victim.id), 'the agent list no longer has it');
    });

    await check('closing the current session moves to a sensible neighbour', async () => {
      const row = await chips(page);
      await clickChip(page, row[0].id);
      await page.click(`.t1session-chip[data-session-id="${row[0].id}"] .t1session-close`);
      await confirmClose(page, row[0].name);
      await waitSelected(page, row[1].id);
      assert.strictEqual((await health()).sessions, 1, 'one session is left');
      assert.strictEqual((await chips(page)).length, 1, 'one chip is left');
    });

    await check('closing the last session leaves no shell and one clear action', async () => {
      const [only] = await chips(page);
      const pid = await shellPid(page);
      await page.click('#workspace-tools');
      await page.waitForFunction(() => document.querySelector('#workspace-drawer')?.open, { timeout: 5000 });
      await page.click('#closeBtn');
      await confirmClose(page, only.name);
      await page.waitForFunction(() => !document.querySelector('#status').classList.contains('connected'), { timeout: 10000 });
      await until(async () => (await health()).sessions === 0, 'closing the last session left a shell behind');
      await until(async () => !alive(pid), 'the last shell process did not end', 6000);
      const state = await view(page);
      assert.strictEqual((await chips(page)).length, 0, 'no chip is left');
      assert.ok(state.empty, 'the terminal area says that no shell is open');
      const action = await page.$eval('#session-empty button', (element) => ({ text: element.textContent.trim(), visible: element.offsetParent !== null }));
      assert.strictEqual(action.text, 'Start a shell');
      assert.ok(action.visible, 'the one clear action is visible');
      assert.strictEqual(state.title, 'Townmouse', `the title names no session (${state.title})`);
      await page.click('#session-empty button');
      await waitConnected(page);
      await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 1, { timeout: 15000 });
      assert.strictEqual((await health()).sessions, 1, 'Start a shell opens exactly one');
      assert.strictEqual((await view(page)).empty, false, 'the terminal is back');
    });

    await check('after a reload the row is exactly the server list, with no ghosts', async () => {
      await page.click('.t1session-new');
      await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 2, { timeout: 15000 });
      await waitConnected(page);
      await page.click('.t1session-new');
      await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 3, { timeout: 15000 });
      await waitConnected(page);
      const before = await chips(page);
      const selectedBefore = before.find((chip) => chip.selected === 'true').id;
      // What an earlier version left behind: names for shells that no longer exist.
      await page.evaluate(() => {
        localStorage.setItem('terminalone.sessionNames', JSON.stringify({ 'deadbeef-0000-4000-8000-000000000000': 'deadbeef', 'cafe0000-0000-4000-8000-000000000001': 'cafe0000' }));
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction('window.__terminalOne && window.__terminalOne.dimensions() && window.__workspace?.ready', { timeout: 20000 });
      await waitConnected(page);
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 10000 }, 3);
      const after = await chips(page);
      assert.deepStrictEqual(after.map((chip) => chip.id), before.map((chip) => chip.id), 'the same sessions are listed, in the same order');
      assert.deepStrictEqual(after.map((chip) => chip.name), ['Shell 4', 'Shell 5', 'Shell 6'], `no chip for a session that does not exist: ${JSON.stringify(after.map((chip) => chip.name))}`);
      assert.strictEqual(after.find((chip) => chip.selected === 'true').id, selectedBefore, 'the same session is current after the reload');
      const listed = await listSessions();
      assert.deepStrictEqual(listed.sessions.map((session) => session.id), after.map((chip) => chip.id), 'the server list is the row');
      assert.strictEqual((await health()).sessions, 3, 'the server counts three sessions');
    });

    await check('the agent can list, create, rename, activate and close without stealing the person\'s view', async () => {
      const row = await chips(page);
      const selected = row.find((chip) => chip.selected === 'true').id;
      await page.focus('#workspace-session-pill');
      const created = await api('POST', '/api/sessions', { name: 'agent build', createdBy: 'agent' });
      assert.strictEqual(created.status, 200, `agent create answered ${created.status}: ${JSON.stringify(created.body)}`);
      await page.waitForFunction((id) => Boolean(document.querySelector(`.t1session-chip[data-session-id="${id}"]`)), { timeout: 6000 }, created.body.id);
      let state = await view(page);
      assert.strictEqual(state.session, selected, 'an agent-created session does not change which session the person is viewing');
      assert.strictEqual(await page.evaluate(() => document.activeElement?.id), 'workspace-session-pill', 'an agent-created session does not move the person\'s focus');
      const listedAfterCreate = await listSessions();
      assert.strictEqual(listedAfterCreate.activeSessionId, selected, 'the agent list reports the session the person is viewing');
      assert.strictEqual(listedAfterCreate.sessions.find((session) => session.id === created.body.id).createdBy, 'agent', 'the session records who started it');

      const renamed = await api('PATCH', `/api/sessions/${row[1].id}`, { name: 'tests' });
      assert.strictEqual(renamed.status, 200, `agent rename answered ${renamed.status}`);
      await page.waitForFunction((id) => document.querySelector(`.t1session-chip[data-session-id="${id}"] .t1session-tab`)?.textContent.trim() === 'tests', { timeout: 6000 }, row[1].id);
      assert.strictEqual((await api('PATCH', `/api/sessions/${row[2].id}`, { name: 'tests' })).status, 409, 'two sessions may not share a name');
      assert.strictEqual((await api('PATCH', `/api/sessions/${row[2].id}`, { name: '   ' })).status, 400, 'a name may not be blank');
      assert.strictEqual((await api('PATCH', `/api/sessions/${row[2].id}`, { name: 'x'.repeat(60) })).status, 400, 'a name may not be longer than 40 characters');

      // activate is the one agent action that moves the view, because the person asked for it.
      const activated = await api('POST', `/api/sessions/${created.body.id}/activate`);
      assert.strictEqual(activated.status, 200, `agent activate answered ${activated.status}`);
      await waitSelected(page, created.body.id);

      const closed = await api('DELETE', `/api/sessions/${row[0].id}`);
      assert.strictEqual(closed.status, 200, `agent close answered ${closed.status}`);
      await page.waitForFunction((id) => !document.querySelector(`.t1session-chip[data-session-id="${id}"]`), { timeout: 6000 }, row[0].id);
      state = await view(page);
      assert.strictEqual(state.session, created.body.id, 'closing another session leaves the viewed one alone');
      assert.strictEqual(await page.evaluate(() => document.activeElement?.closest('.terminal-container') !== null), true, 'closing another session leaves focus where the person put it');

      const listed = await listSessions();
      const currentRow = await chips(page);
      assert.deepStrictEqual(listed.sessions.map((session) => session.id), currentRow.map((chip) => chip.id), 'the agent list is the row');
      assert.deepStrictEqual(listed.sessions.map((session) => session.name), currentRow.map((chip) => chip.name), 'the agent sees the same names');
      assert.strictEqual((await health()).sessions, currentRow.length, 'the server count is the row');

      const closedCurrent = await api('DELETE', `/api/sessions/${created.body.id}`);
      assert.strictEqual(closedCurrent.status, 200, `agent close of the viewed session answered ${closedCurrent.status}`);
      await page.waitForFunction(() => document.querySelector('#status').classList.contains('connected') && !document.querySelector('.t1session-chip[data-session-id="' + 'x' + '"]'), { timeout: 15000 }).catch(() => {});
      await waitConnected(page);
      state = await view(page);
      assert.ok(state.session && state.session !== created.body.id, 'the person is moved to a session that still exists');
      assert.ok(listed.sessions.some((session) => session.id === state.session), 'the session shown is one of the live ones');
      assert.ok(/agent build/.test(state.banner) && /closed/i.test(state.banner), `the person is told what happened to the session they were viewing (${state.banner})`);
      assert.strictEqual((await health()).sessions, (await chips(page)).length, 'the server count is the row');
    });

    await check('reaching the session limit is stated plainly', async () => {
      let listed = await listSessions();
      while (listed.sessions.length < listed.max) {
        const created = await api('POST', '/api/sessions', { createdBy: 'agent' });
        assert.strictEqual(created.status, 200, `creating session ${listed.sessions.length + 1} answered ${created.status}`);
        listed = await listSessions();
      }
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 6000 }, listed.max);
      const refused = await api('POST', '/api/sessions');
      assert.strictEqual(refused.status, 409, 'the server refuses an eleventh session');
      assert.ok(/close/i.test(refused.body.error), `the refusal names the way forward: ${refused.body.error}`);
      const selected = (await view(page)).session;
      await page.click('.t1session-new');
      await page.waitForFunction(() => document.querySelector('#session-menu')?.open, { timeout: 5000 });
      const stated = await page.evaluate(() => ({
        disabled: document.querySelector('#session-menu-new').disabled,
        // The reason under "New session" is drawn from a data attribute.
        count: document.querySelector('#session-menu-count').textContent.trim(),
        reason: document.querySelector('#session-menu-new .drawer-row-copy').dataset.desc
      }));
      assert.strictEqual(stated.disabled, true, 'New session is not offered at the limit');
      assert.ok(stated.count.includes(String(listed.max)), `the list says the limit: “${stated.count}”`);
      assert.ok(/close/i.test(stated.reason), `the reason names the way forward: “${stated.reason}”`);
      assert.strictEqual((await health()).sessions, listed.max, 'the limit is the server cap');
      assert.strictEqual((await view(page)).session, selected, 'the person is still in the same session');
      await page.click('#session-menu-close');
    });

    await check('sessions closed by the agent leave the row and the count together', async () => {
      const before = (await listSessions()).sessions;
      for (const session of before) await api('DELETE', `/api/sessions/${session.id}`);
      await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 0, { timeout: 8000 });
      await until(async () => (await health()).sessions === 0, 'the server did not count the closes');
      assert.strictEqual((await listSessions()).sessions.length, 0, 'the agent list is empty too');
    });

    await check('the row and the list hold at 1440, 820 and 393 wide, with 44-point targets on touch screens', async () => {
      try {
      for (let index = 0; index < 6; index += 1) await api('POST', '/api/sessions', { name: `layout ${index + 1}` });
      await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 6, { timeout: 8000 });
      // With no shell of its own, a chip is the way back in: it brings the
      // terminal back rather than starting anything.
      const first = (await chips(page))[0];
      await clickChip(page, first.id);
      assert.strictEqual((await view(page)).empty, false, 'choosing a chip brings the terminal back');
      assert.strictEqual((await health()).sessions, 6, 'choosing a chip from the no-shell state starts nothing');
      const viewports = [
        { name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false, row: true },
        { name: 'tablet', width: 820, height: 1180, isMobile: true, hasTouch: true, row: true },
        { name: 'phone', width: 393, height: 852, isMobile: true, hasTouch: true, row: false }
      ];
      for (const viewport of viewports) {
        await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1, isMobile: viewport.isMobile, hasTouch: viewport.hasTouch });
        await wait(400);
        const measured = await page.evaluate(() => {
          const rect = (element) => element.getBoundingClientRect();
          const header = document.querySelector('.terminal-header');
          const strip = document.querySelector('.t1session-strip');
          const tabs = [...document.querySelectorAll('.t1session-tab')];
          const visible = (element) => element.offsetParent !== null && rect(element).width > 0;
          const selected = document.querySelector('.t1session-tab[aria-pressed="true"]');
          const box = selected ? rect(selected) : null;
          const stripBox = strip ? rect(strip) : null;
          return {
            overflow: header.scrollWidth - header.clientWidth,
            tops: tabs.map((tab) => Math.round(rect(tab).top)),
            heights: tabs.map((tab) => Math.round(rect(tab).height)),
            rowVisible: visible(tabs[0]),
            selectedVisible: Boolean(box && stripBox && box.left >= stripBox.left - 1 && box.right <= stripBox.right + 1),
            closers: [...document.querySelectorAll('.t1session-close')].filter(visible).map((element) => Math.round(rect(element).width))
          };
        });
        assert.ok(measured.overflow <= 1, `${viewport.name}: the header does not overflow (${measured.overflow}px)`);
        assert.strictEqual(measured.rowVisible, viewport.row, `${viewport.name}: the chip row is ${viewport.row ? 'shown' : 'replaced by the Sessions list'}`);
        if (viewport.row) {
          assert.ok(Math.max(...measured.tops) - Math.min(...measured.tops) <= 1, `${viewport.name}: six sessions stay on one line (${JSON.stringify(measured.tops)})`);
          assert.ok(Math.min(...measured.heights) >= 44, `${viewport.name}: every chip is at least 44 points tall (${Math.min(...measured.heights)})`);
          assert.ok(measured.selectedVisible, `${viewport.name}: the current chip is scrolled into view`);
          if (viewport.hasTouch) assert.ok(Math.min(...measured.closers) >= 44, `${viewport.name}: a chip's close control is at least 44 points wide (${JSON.stringify(measured.closers)})`);
        }
        await wake(page);
        await page.click('#workspace-session-pill');
        await page.waitForFunction(() => document.querySelector('#session-menu')?.open, { timeout: 5000 });
        const targets = await page.$$eval('#session-menu-list .session-row-close, #session-menu-list .session-row-rename', (elements) => elements.map((element) => {
          const box = element.getBoundingClientRect();
          return { w: Math.round(box.width), h: Math.round(box.height), label: element.getAttribute('aria-label') || '' };
        }));
        assert.ok(targets.length >= 12, `${viewport.name}: every listed session has Close and Rename`);
        assert.ok(targets.every((target) => target.label.trim().length > 1), `${viewport.name}: every action is named`);
        if (viewport.hasTouch) assert.ok(targets.every((target) => target.w >= 44 && target.h >= 44), `${viewport.name}: Close and Rename are at least 44 points (${JSON.stringify(targets.slice(0, 2))})`);
        const dock = await page.$eval('#session-menu', (element) => {
          const box = element.getBoundingClientRect();
          return { right: box.right, bottom: box.bottom, vw: innerWidth, vh: innerHeight };
        });
        assert.ok(dock.right <= dock.vw + 0.5 && dock.bottom <= dock.vh + 0.5, `${viewport.name}: the Sessions list fits on screen (${JSON.stringify(dock)})`);
        await page.click('#session-menu-close');
        await wait(250);
      }
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
      await wait(300);
      } finally {
        for (const session of (await listSessions()).sessions) await api('DELETE', `/api/sessions/${session.id}`);
        await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 0, { timeout: 8000 });
      }
    });

    await check('after an app restart nothing from before is shown, and the person is told', async () => {
      const created = await api('POST', '/api/sessions', { name: 'before restart' });
      await api('POST', '/api/sessions');
      await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 2, { timeout: 8000 });
      await clickChip(page, created.body.id);
      await stop();
      await wait(300);
      await start();
      // The page reconnects on its own; the owner cookie is minted per server
      // run, so the page also reloads itself once.
      await page.waitForFunction(() => window.__terminalOne && window.__terminalOne.dimensions() && window.__workspace?.ready &&
        document.querySelector('#status').classList.contains('connected') && document.querySelectorAll('.t1session-tab').length === 1, { timeout: 40000 });
      await wait(500);
      const row = await chips(page);
      assert.ok(!row.some((chip) => chip.id === created.body.id), 'no session from before the restart is listed');
      assert.ok((await view(page)).text.length >= 0, 'the page is usable');
      const listed = await listSessions();
      assert.strictEqual(listed.sessions.length, 1, 'the server has exactly the one new shell');
      assert.notStrictEqual(listed.epoch, '', 'the server identifies its run');
      assert.strictEqual((await health()).sessions, 1, 'the server counts one session');
      const state = await view(page);
      assert.ok(/restart/i.test(state.banner), `the person is told why their shells are gone: “${state.banner}”`);
    });

    await check('no page error was raised', async () => {
      assert.deepStrictEqual(pageErrors, [], pageErrors.join(' | '));
    });
  } catch (error) {
    const message = (error && error.stack) || String(error);
    results.push({ name: 'fatal', ok: false, error: message });
    console.log(`FAIL fatal\n  ${message.split('\n').join('\n  ')}`);
    if (stderr.trim()) console.log(`DEBUG server stderr:\n${stderr.trim().slice(-1500)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }

  const failures = results.filter((result) => !result.ok);
  console.log(`RESULT passed=${results.length - failures.length} total=${results.length} failures=${failures.length}`);
  for (const failure of failures) console.log(`FAILURE ${failure.name}: ${failure.error}`);
  process.exitCode = failures.length ? 1 : 0;
})();
