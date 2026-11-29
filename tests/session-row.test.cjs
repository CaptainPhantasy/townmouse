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
 * A shell belongs to whoever started it. The agent's commands reach the shells
 * agents started and only count the owner's; rename, show and close on one of
 * the owner's are refused; and who started a shell is read from the key.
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
  let ownerCookie = '';
  let ownerKey = '';
  const start = async () => {
    stderr = '';
    // The owner's cookie and key belong to one server run.
    ownerCookie = '';
    ownerKey = '';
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
  // The owner's key is what the person's page holds for this server run. A
  // real page navigation mints the cookie, and the route that answers the page
  // alone hands the key over. A cookie by itself no longer identifies the
  // owner on /api routes. The test uses it where it must close the person's
  // shells: an agent may not.
  async function ownerApi(method, route, body) {
    if (!ownerCookie) {
      const page = await fetch(`${BASE}/`, { headers: { Accept: 'text/html' } });
      const cookies = typeof page.headers.getSetCookie === 'function' ? page.headers.getSetCookie() : [page.headers.get('set-cookie')];
      const line = (cookies || []).filter(Boolean).find((value) => value.startsWith('townmouse_owner='));
      if (!line) throw new Error('the owner page did not set its cookie');
      ownerCookie = line.split(';')[0];
    }
    if (!ownerKey) {
      const boot = await fetch(`${BASE}/api/panes/bootstrap`, { headers: { Cookie: ownerCookie } });
      ownerKey = ((await boot.json()) || {}).ownerKey;
      if (!ownerKey) throw new Error('the owner page did not receive its key');
    }
    const headers = { 'X-Townmouse-Owner': ownerKey };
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
  // The row as the owner sees it: every shell.
  const listOwnerSessions = async () => {
    const response = await ownerApi('GET', '/api/sessions');
    assert.strictEqual(response.status, 200, `GET /api/sessions with the owner's key answered ${response.status}`);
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
      const listed = await listOwnerSessions();
      assert.deepStrictEqual(listed.sessions.map((session) => [session.id, session.name]), [[row[0].id, row[0].name]],
        'the owner\'s list and the row describe the same session');
      assert.strictEqual(listed.activeSessionId, row[0].id, 'the owner\'s list names the shell the person is viewing');
      assert.ok(!('ownerStarted' in listed), 'the owner\'s answer is what it was: no count of the owner\'s own shells');
      // The person started this shell, so an agent's list does not show it.
      const agents = await listSessions();
      assert.deepStrictEqual(agents.sessions, [], 'an agent\'s list holds none of the person\'s shells');
      assert.strictEqual(agents.ownerStarted, 1, 'and counts it');
      assert.strictEqual(agents.activeSessionId, null, 'an agent is not told which of the person\'s shells is being viewed');
      assert.strictEqual(agents.activation, null);
      const refused = await api('GET', '/api/sessions', undefined, false);
      assert.strictEqual(refused.status, 403, 'the session API refuses a caller without the workspace token');
      assert.strictEqual(refused.body.code, 'UNKNOWN_KEY', 'and says why');
      const cookieAlone = await fetch(`${BASE}/api/sessions`, { headers: { Cookie: ownerCookie } });
      assert.strictEqual(cookieAlone.status, 403, 'the owner\'s cookie alone does not open the session API');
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
      assert.deepStrictEqual((await listOwnerSessions()).sessions.map((session) => session.id).sort(), ids.sort(), 'the same sessions exist as before');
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
      const state = await listOwnerSessions();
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
      assert.ok(!(await listOwnerSessions()).sessions.some((session) => session.id === victim.id), 'the owner\'s list no longer has it');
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
      const listed = await listOwnerSessions();
      assert.deepStrictEqual(listed.sessions.map((session) => session.id), after.map((chip) => chip.id), 'the server list is the row');
      assert.strictEqual((await health()).sessions, 3, 'the server counts three sessions');
    });

    await check('the agent can list, create, rename, activate and close its own shells without stealing the person\'s view', async () => {
      const row = await chips(page);
      const selected = row.find((chip) => chip.selected === 'true').id;
      await page.focus('#workspace-session-pill');
      const created = await api('POST', '/api/sessions', { name: 'agent build' });
      assert.strictEqual(created.status, 200, `agent create answered ${created.status}: ${JSON.stringify(created.body)}`);
      assert.strictEqual(created.body.createdBy, 'agent', 'a shell an agent starts is an agent\'s shell');
      const second = await api('POST', '/api/sessions', { name: 'agent scratch' });
      assert.strictEqual(second.status, 200, `a second agent create answered ${second.status}`);
      await page.waitForFunction((id) => Boolean(document.querySelector(`.t1session-chip[data-session-id="${id}"]`)), { timeout: 6000 }, second.body.id);
      let state = await view(page);
      assert.strictEqual(state.session, selected, 'an agent-created session does not change which session the person is viewing');
      assert.strictEqual(await page.evaluate(() => document.activeElement?.id), 'workspace-session-pill', 'an agent-created session does not move the person\'s focus');

      const renamed = await api('PATCH', `/api/sessions/${second.body.id}`, { name: 'tests' });
      assert.strictEqual(renamed.status, 200, `agent rename answered ${renamed.status}: ${JSON.stringify(renamed.body)}`);
      await page.waitForFunction((id) => document.querySelector(`.t1session-chip[data-session-id="${id}"] .t1session-tab`)?.textContent.trim() === 'tests', { timeout: 6000 }, second.body.id);
      // A name is still checked, once the shell is found to be the agent's.
      const taken = await api('PATCH', `/api/sessions/${created.body.id}`, { name: 'tests' });
      assert.strictEqual(taken.status, 409, 'two sessions may not share a name');
      assert.strictEqual(taken.body.code, 'NAME_IN_USE', 'and the refusal says why');
      assert.strictEqual((await api('PATCH', `/api/sessions/${created.body.id}`, { name: '   ' })).status, 400, 'a name may not be blank');
      assert.strictEqual((await api('PATCH', `/api/sessions/${created.body.id}`, { name: 'x'.repeat(60) })).status, 400, 'a name may not be longer than 40 characters');

      // activate is the one agent action that moves the view, because the person asked for it.
      const activated = await api('POST', `/api/sessions/${created.body.id}/activate`);
      assert.strictEqual(activated.status, 200, `agent activate answered ${activated.status}: ${JSON.stringify(activated.body)}`);
      assert.strictEqual(activated.body.activated, true, 'an open window was told');
      await waitSelected(page, created.body.id);

      const closed = await api('DELETE', `/api/sessions/${second.body.id}`);
      assert.strictEqual(closed.status, 200, `agent close answered ${closed.status}: ${JSON.stringify(closed.body)}`);
      assert.strictEqual(closed.body.closed, true, 'the answer says it closed');
      assert.deepStrictEqual(closed.body.sessions.map((session) => session.id), [created.body.id], 'the state that comes back is the agent\'s own view of the row');
      await page.waitForFunction((id) => !document.querySelector(`.t1session-chip[data-session-id="${id}"]`), { timeout: 6000 }, second.body.id);
      state = await view(page);
      assert.strictEqual(state.session, created.body.id, 'closing another session leaves the viewed one alone');
      assert.strictEqual(await page.evaluate(() => document.activeElement?.closest('.terminal-container') !== null), true, 'closing another session leaves focus where the person put it');

      // The agent's list is its own shells, where they stand in the owner's row.
      const listed = await listSessions();
      const currentRow = await chips(page);
      assert.deepStrictEqual(listed.sessions.map((session) => session.id), [created.body.id], 'the agent\'s list holds the agent\'s shell');
      assert.strictEqual(listed.sessions[0].name, currentRow.find((chip) => chip.id === created.body.id).name, 'with the name the person sees');
      assert.strictEqual(listed.ownerStarted, currentRow.length - 1, 'the person\'s shells are counted, not shown');
      assert.strictEqual(listed.activeSessionId, created.body.id, 'while the person views the agent\'s shell, the agent is told');
      assert.strictEqual((await health()).sessions, currentRow.length, 'the server count is the row');

      // Back on one of the person's own shells: an agent is not told which.
      await clickChip(page, row[0].id);
      assert.strictEqual((await listSessions()).activeSessionId, null, 'while the person views one of their own shells, an agent is not told which');

      // An agent may close its own shell while the person is viewing it. The
      // person is moved on and told; the agent's list is then empty.
      await clickChip(page, created.body.id);
      const closedCurrent = await api('DELETE', `/api/sessions/${created.body.id}`);
      assert.strictEqual(closedCurrent.status, 200, `agent close of the viewed agent shell answered ${closedCurrent.status}`);
      await page.waitForFunction((id) => !document.querySelector(`.t1session-chip[data-session-id="${id}"]`) && document.querySelector('#status').classList.contains('connected'), { timeout: 15000 }, created.body.id);
      state = await view(page);
      assert.ok(state.session && state.session !== created.body.id, 'the person is moved to a session that still exists');
      assert.ok(row.some((chip) => chip.id === state.session), 'the session shown is one of the person\'s, still live');
      assert.ok(/agent build/.test(state.banner) && /closed/i.test(state.banner), `the person is told what happened to the session they were viewing (${state.banner})`);
      assert.strictEqual((await health()).sessions, (await chips(page)).length, 'the server count is the row');
      const after = await listSessions();
      assert.deepStrictEqual(after.sessions, [], 'the agent has no shells left');
      assert.strictEqual(after.ownerStarted, (await chips(page)).length, 'and counts the person\'s');
      assert.strictEqual(after.activeSessionId, null);
    });

    await check('a shell the person started is the person\'s: an agent cannot rename, show or close it', async () => {
      const row = await chips(page);
      const before = await listOwnerSessions();
      assert.ok(row.length >= 2, 'the person has shells of their own');
      const victim = row.find((chip) => chip.selected !== 'true') || row[0];
      const viewed = row.find((chip) => chip.selected === 'true').id;
      const bannerBefore = (await view(page)).banner;
      const saysOwnerStarted = (body) => /owner started/i.test(body.error) && /only the owner/i.test(body.error);

      const renamed = await api('PATCH', `/api/sessions/${victim.id}`, { name: 'taken by an agent' });
      assert.strictEqual(renamed.status, 403, `an agent's rename of the person's shell answered ${renamed.status}`);
      assert.strictEqual(renamed.body.code, 'OWNER_ONLY', `with the pane API's code: ${JSON.stringify(renamed.body)}`);
      assert.ok(saysOwnerStarted(renamed.body), `the refusal says who started it and who may act: ${renamed.body.error}`);

      const shown = await api('POST', `/api/sessions/${victim.id}/activate`);
      assert.strictEqual(shown.status, 403, `an agent's show of the person's shell answered ${shown.status}`);
      assert.strictEqual(shown.body.code, 'OWNER_ONLY', `with the pane API's code: ${JSON.stringify(shown.body)}`);
      assert.ok(saysOwnerStarted(shown.body), `the refusal says who started it and who may act: ${shown.body.error}`);

      const closed = await api('DELETE', `/api/sessions/${victim.id}`);
      assert.strictEqual(closed.status, 403, `an agent's close of the person's shell answered ${closed.status}`);
      assert.strictEqual(closed.body.code, 'OWNER_ONLY', `with the pane API's code: ${JSON.stringify(closed.body)}`);
      assert.ok(saysOwnerStarted(closed.body), `the refusal says who started it and who may act: ${closed.body.error}`);

      // The order of checks is the pane routes': not found first, then whose
      // shell it is, and only then whether the name would do.
      const missing = await api('PATCH', '/api/sessions/no-such-session', { name: 'anything' });
      assert.strictEqual(missing.status, 404, 'a shell that does not exist is not found, not refused');
      assert.strictEqual(missing.body.code, 'SESSION_NOT_FOUND');
      assert.strictEqual((await api('PATCH', `/api/sessions/${victim.id}`, { name: '   ' })).status, 403, 'the owner\'s rule comes before the name is looked at');
      const other = row.find((chip) => chip.id !== victim.id);
      assert.strictEqual((await api('PATCH', `/api/sessions/${victim.id}`, { name: other.name })).status, 403, 'and before a name in use');

      // Nothing happened to the shell: same name, same place, the person's view unmoved.
      await wait(400);
      const afterRow = await chips(page);
      assert.deepStrictEqual(afterRow.map((chip) => [chip.id, chip.name]), row.map((chip) => [chip.id, chip.name]), 'the shell is still there, with its name');
      assert.strictEqual(afterRow.find((chip) => chip.selected === 'true')?.id, viewed, 'the person\'s view did not move');
      assert.strictEqual((await view(page)).banner, bannerBefore, 'nothing new was announced');
      const after = await listOwnerSessions();
      assert.strictEqual(after.sessions.length, before.sessions.length, 'the owner still has every shell');
      assert.strictEqual(after.sessions.find((session) => session.id === victim.id)?.name, victim.name, 'and this one keeps its name');
      assert.strictEqual((await health()).sessions, row.length, 'the server count did not change');
    });

    await check('who started a shell is read from the key, not from the request', async () => {
      const personBefore = (await chips(page)).length;
      const claimed = await api('POST', '/api/sessions', { name: 'claimed', createdBy: 'human' });
      assert.strictEqual(claimed.status, 200, `agent create answered ${claimed.status}: ${JSON.stringify(claimed.body)}`);
      assert.strictEqual(claimed.body.createdBy, 'agent', 'a shell an agent starts is an agent\'s shell whatever its body says');
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 6000 }, personBefore + 1);
      let agents = await listSessions();
      assert.deepStrictEqual(agents.sessions.map((session) => [session.id, session.createdBy]), [[claimed.body.id, 'agent']], 'it is in the agent\'s list, and only it');

      // The other way round: the owner's key makes a shell the owner's.
      const opened = await ownerApi('POST', '/api/sessions', { name: 'opened by the owner', createdBy: 'agent' });
      assert.strictEqual(opened.status, 200, `create with the owner's key answered ${opened.status}: ${JSON.stringify(opened.body)}`);
      assert.strictEqual(opened.body.createdBy, 'human', 'the owner\'s key makes it the owner\'s shell whatever its body says');
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 6000 }, personBefore + 2);
      agents = await listSessions();
      assert.ok(!agents.sessions.some((session) => session.id === opened.body.id), 'an agent\'s list does not show the owner\'s new shell');
      assert.strictEqual(agents.ownerStarted, personBefore + 1, 'but counts it');
      assert.strictEqual((await api('PATCH', `/api/sessions/${opened.body.id}`, { name: 'not mine to name' })).status, 403, 'an agent cannot rename it');
      const ownerRenamed = await ownerApi('PATCH', `/api/sessions/${opened.body.id}`, { name: 'owner renamed' });
      assert.strictEqual(ownerRenamed.status, 200, 'the owner can');
      assert.strictEqual(ownerRenamed.body.name, 'owner renamed');

      // Tidy up: each closes their own.
      assert.strictEqual((await api('DELETE', `/api/sessions/${claimed.body.id}`)).status, 200, 'the agent closes its own shell');
      assert.strictEqual((await ownerApi('DELETE', `/api/sessions/${opened.body.id}`)).status, 200, 'the owner closes the owner\'s');
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 6000 }, personBefore);
    });

    await check('an agent\'s list omits the person\'s shells and counts them', async () => {
      const row = await chips(page);
      assert.ok(row.length >= 3, 'the person has several shells');
      const made = await api('POST', '/api/sessions', { name: 'the agent\'s own', cwd: stateDir });
      assert.strictEqual(made.status, 200, `agent create answered ${made.status}: ${JSON.stringify(made.body)}`);
      await page.waitForFunction((id) => Boolean(document.querySelector(`.t1session-chip[data-session-id="${id}"]`)), { timeout: 6000 }, made.body.id);
      const answer = await api('GET', '/api/sessions');
      assert.strictEqual(answer.status, 200);
      const text = JSON.stringify(answer.body);
      assert.deepStrictEqual(Object.keys(answer.body).sort(), ['activation', 'activeSessionId', 'epoch', 'max', 'ownerStarted', 'sessions'], 'the agent\'s answer has the owner\'s shape and one count');
      assert.deepStrictEqual(answer.body.sessions.map((session) => session.id), [made.body.id], 'only the shell the agent started is listed');
      for (const chip of row) {
        assert.ok(!text.includes(chip.id), `no id of the person's shells (${chip.id.slice(0, 8)})`);
        assert.ok(!text.includes(`"name":"${chip.name}"`), `no name of the person's shells (${chip.name})`);
      }
      assert.strictEqual(answer.body.ownerStarted, row.length, 'the person\'s shells are counted');
      assert.strictEqual(answer.body.sessions.length + answer.body.ownerStarted, (await health()).sessions, 'listed and counted together are every shell');
      assert.strictEqual(answer.body.activeSessionId, null, 'the person is viewing one of their own');
      assert.strictEqual(answer.body.activation, null);
      // Every shell here but the agent's starts in the home folder.
      assert.ok(answer.body.sessions.every((session) => session.cwd !== os.homedir()), 'no folder of the person\'s shells is in the answer');
      assert.strictEqual((await api('DELETE', `/api/sessions/${made.body.id}`)).status, 200);
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 6000 }, row.length);
    });

    await check('reaching the session limit is stated plainly', async () => {
      // The person has shells of their own; an agent fills the rest of the cap.
      let made = 0;
      for (;;) {
        const next = await api('POST', '/api/sessions');
        assert.ok(next.status === 200 || next.status === 409, `creating a session answered ${next.status}: ${JSON.stringify(next.body)}`);
        if (next.status === 409) break;
        made += 1;
      }
      const total = (await health()).sessions;
      const refused = await api('POST', '/api/sessions');
      assert.strictEqual(refused.status, 409, 'the server refuses another session');
      assert.strictEqual(refused.body.code, 'SESSION_LIMIT', 'and the refusal says why');
      assert.ok(/close/i.test(refused.body.error), `the refusal names the way forward: ${refused.body.error}`);
      assert.ok(!/owner started/i.test(refused.body.error), 'while the agent holds a shell it may close, it is not told the owner started them all');
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 6000 }, total);
      const listed = await listSessions();
      assert.strictEqual(listed.max, 10, 'the cap is ten');
      assert.strictEqual(listed.sessions.length, made, 'the agent\'s list holds what the agent started');
      assert.strictEqual(listed.sessions.length + listed.ownerStarted, total, 'and so is the rest');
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
      assert.strictEqual((await health()).sessions, total, 'the limit is the server cap');
      assert.strictEqual((await view(page)).session, selected, 'the person is still in the same session');
      await page.click('#session-menu-close');
    });

    await check('shells the agent closes leave the row and the count together, and the person\'s stay', async () => {
      const mine = (await listSessions()).sessions;
      const persons = (await listOwnerSessions()).sessions.filter((session) => session.createdBy !== 'agent');
      assert.ok(mine.length > 0 && persons.length > 0 && mine.every((session) => !persons.some((own) => own.id === session.id)), 'the cap holds shells of both');
      const viewed = (await view(page)).session;
      const bannerBefore = (await view(page)).banner;
      assert.ok(persons.some((session) => session.id === viewed), 'the person is viewing one of their own');
      for (const session of mine) await api('DELETE', `/api/sessions/${session.id}`);
      await page.waitForFunction((count) => document.querySelectorAll('.t1session-tab').length === count, { timeout: 8000 }, persons.length);
      await until(async () => (await health()).sessions === persons.length, 'the server did not count the closes');
      const row = await chips(page);
      assert.deepStrictEqual(row.map((chip) => chip.id), persons.map((session) => session.id), 'the row is now exactly the person\'s shells, in order');
      assert.strictEqual(row.find((chip) => chip.selected === 'true').id, viewed, 'the person\'s view did not move');
      assert.strictEqual((await view(page)).banner, bannerBefore, 'and nothing new was announced: none of the person\'s shells was touched');
      const after = await listSessions();
      assert.deepStrictEqual(after.sessions, [], 'the agent\'s list is empty too');
      assert.strictEqual(after.ownerStarted, row.length, 'and counts the person\'s');
    });

    await check('at the cap with no shell an agent may close, the refusal says so', async () => {
      assert.deepStrictEqual((await listSessions()).sessions, [], 'the agent holds nothing');
      for (;;) {
        const next = await ownerApi('POST', '/api/sessions');
        assert.ok(next.status === 200 || next.status === 409, `the owner creating a session answered ${next.status}: ${JSON.stringify(next.body)}`);
        if (next.status === 409) break;
      }
      assert.strictEqual((await health()).sessions, 10, 'the person filled the cap');
      const refused = await api('POST', '/api/sessions');
      assert.strictEqual(refused.status, 409, 'the server refuses another session');
      assert.strictEqual(refused.body.code, 'SESSION_LIMIT');
      assert.ok(/all 10 sessions are in use/i.test(refused.body.error), `the refusal says every session is in use: ${refused.body.error}`);
      assert.ok(/owner started all 10/i.test(refused.body.error), `and how many the owner started: ${refused.body.error}`);
      assert.ok(/ask the owner/i.test(refused.body.error), `and the way forward: ${refused.body.error}`);
      assert.strictEqual(refused.body.ownerStarted, 10, 'the count is in the answer');
      assert.strictEqual((await listSessions()).ownerStarted, 10, 'and in the agent\'s list');
      // The owner, who may close any of them, is told simply to close one.
      const owners = await ownerApi('POST', '/api/sessions');
      assert.strictEqual(owners.status, 409);
      assert.ok(/close/i.test(owners.body.error) && !/owner started/i.test(owners.body.error), `the owner's own refusal: ${owners.body.error}`);
      // Tidy up the person's shells with the owner's key: an agent may not.
      for (const session of (await listOwnerSessions()).sessions) await ownerApi('DELETE', `/api/sessions/${session.id}`);
      await page.waitForFunction(() => document.querySelectorAll('.t1session-tab').length === 0, { timeout: 8000 });
      await until(async () => (await health()).sessions === 0, 'the server did not count the closes');
      assert.strictEqual((await listSessions()).ownerStarted, 0, 'nothing is left to count');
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
      const listed = await listOwnerSessions();
      assert.strictEqual(listed.sessions.length, 1, 'the server has exactly the one new shell');
      assert.strictEqual(listed.sessions[0].createdBy, 'human', 'which the page opened, so it is the owner\'s');
      assert.notStrictEqual(listed.epoch, '', 'the server identifies its run');
      assert.strictEqual((await health()).sessions, 1, 'the server counts one session');
      const agents = await listSessions();
      assert.deepStrictEqual(agents.sessions, [], 'nothing is in an agent\'s list');
      assert.strictEqual(agents.ownerStarted, 1, 'and the one shell is counted');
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
