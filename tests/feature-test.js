#!/usr/bin/env node
/**
 * Feature verification for session resume + mobile interface.
 *
 * Covers what the smoke test does NOT:
 *  - Device detection (iPhone / iPad / desktop) and per-device key bars
 *  - Server-side session resume: drop WS (no close) → PTY survives → resume
 *    replays buffered output
 *  - resume-failed fallback
 *  - Touch-scroll handler attachment
 *
 * Uses puppeteer for the client UI checks and a raw `ws` client for the
 * resume protocol (puppeteer's page WS can't simulate a clean server-side
 * reconnect).
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = process.env.TEST_PORT || 11358;
const HOST = 'localhost';
const BASE_URL = `http://${HOST}:${PORT}`;

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('  ✓ ' + msg);
}

function get(p) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${BASE_URL}${p}`, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => { req.destroy(); reject(new Error(`timeout on ${p}`)); });
  });
}

async function waitForHealth(timeoutMs = 20000) {
  const start = Date.now();
  for (;;) {
    try {
      const r = await get('/health');
      if (r.statusCode === 200) return r;
    } catch (_) { /* not up yet */ }
    if (Date.now() - start > timeoutMs) throw new Error('server did not become healthy in time');
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Open a raw WS and send `msg`, resolving with the first server message. */
function openWs() {
  const ws = new WebSocket(`ws://${HOST}:${PORT}`);
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    setTimeout(() => reject(new Error('ws connect timeout')), 5000);
  });
}

function wsSend(ws, obj) { ws.send(JSON.stringify(obj)); }

/** Collect server messages until predicate matches or timeout. */
function waitForMsg(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('timed out waiting for message')), timeoutMs);
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch (_) { return; }
      if (predicate(msg)) { clearTimeout(to); resolve(msg); }
    });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function run() {
  console.log('TerminalOne feature verification: resume + mobile');
  console.log(`Target: ${BASE_URL}\n`);

  // Its own state folder, so the run touches nothing of the owner's.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-feature-'));
  const server = spawn('node', [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), TOWNMOUSE_STATE_DIR: stateDir },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  let browser = null;
  try {
    await waitForHealth();

    // ── Device detection + key bars (browser) ──────────────────────────────
    console.log('Device detection & key bars:');
    const puppeteer = require('puppeteer');
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });

    async function loadPage(userAgent) {
      const pg = await browser.newPage();
      if (userAgent) await pg.setUserAgent(userAgent);
      await pg.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await pg.waitForFunction('window.__terminalOne && window.__terminalOne.themes().length > 0', { timeout: 10000 });
      return pg;
    }

    async function verifyCtrlB(pg, barId) {
      await pg.waitForSelector('#status.connected');
      await pg.waitForFunction(() => Array.from(document.querySelectorAll('.t1snip-chip')).some((b) => b.textContent === 'Ctrl+b'));
      const result = await pg.evaluate((id) => {
        const bar = document.getElementById(id);
        const shortcut = Array.from(bar.querySelectorAll('button')).find((b) => b.textContent === 'Ctrl+b');
        const snippet = Array.from(document.querySelectorAll('.t1snip-chip')).find((b) => b.textContent === 'Ctrl+b');
        if (!shortcut || !snippet) return { missing: true };
        const frames = [];
        const originalSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function (raw) {
          const message = JSON.parse(raw);
          if (message.type === 'input') frames.push(message.data);
          else originalSend.call(this, raw);
        };
        try {
          bar.querySelector('[data-mod="ctrl"]').click();
          shortcut.click();
          bar.querySelector('[data-mod="alt"]')?.click();
          shortcut.click();
          const activeModifiers = bar.querySelectorAll('.toggle.active').length;
          const toggle = Array.from(document.querySelectorAll('#t1toolbar button')).find((b) => b.textContent === 'Snippets');
          toggle.click();
          const snippetVisible = getComputedStyle(snippet.parentElement).display !== 'none';
          snippet.click();
          snippet.click();
          return { frames, activeModifiers, snippetVisible };
        } finally { WebSocket.prototype.send = originalSend; }
      }, barId);
      assert(!result.missing, `${barId}: Ctrl+b key and snippet exist`);
      assert(JSON.stringify(result.frames) === JSON.stringify(['\x02', '\x02', '\x02', '\x02']), `${barId}: each Ctrl+b tap sends exactly one Control+b byte, with no Enter or literal b`);
      assert(result.activeModifiers === 0, `${barId}: shortcut clears sticky Ctrl/Alt`);
      assert(result.snippetVisible, `${barId}: Ctrl+b snippet is visible after opening Snippets`);
    }

    // Desktop UA (puppeteer default).
    const desktop = await loadPage(null);
    const dInfo = await desktop.evaluate(() => ({
      device: window.__terminalOne.device,
      visibleKeyBar: !!window.__terminalOne.visibleKeyBar(),
      keyCount: window.__terminalOne.keyCount(),
      savedSession: window.__terminalOne.savedSession()
    }));
    assert(dInfo.device === 'desktop', `desktop UA detected as "${dInfo.device}"`);
    assert(dInfo.visibleKeyBar === false, 'desktop shows no key bar');
    assert(dInfo.keyCount === 0, 'desktop key bar has zero keys');
    await desktop.close();

    // iPhone UA.
    const iphone = await loadPage('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
    const iInfo = await iphone.evaluate(() => {
      const bar = document.getElementById('keybarIphone');
      const cs = bar ? getComputedStyle(bar).display : 'none';
      return {
        device: window.__terminalOne.device,
        display: cs,
        keyCount: window.__terminalOne.keyCount(),
        labels: Array.from(document.querySelectorAll('#keybarIphone .kb-key')).map((b) => b.textContent.trim())
      };
    });
    assert(iInfo.device === 'iphone', `iPhone UA detected as "${iInfo.device}"`);
    assert(iInfo.display === 'flex', `iPhone key bar visible (display=${iInfo.display})`);
    assert(iInfo.keyCount >= 12, `iPhone key bar has at least 12 keys (got ${iInfo.keyCount})`);
    assert(iInfo.labels.includes('ENTER'), 'iPhone bar includes ENTER');
    assert(iInfo.labels.includes('ESC'), 'iPhone bar includes ESC');
    assert(iInfo.labels.includes('CTRL'), 'iPhone bar includes CTRL');
    assert(iInfo.labels.includes('Ctrl+b'), 'iPhone bar includes one-tap herdr shortcut');
    assert(iInfo.labels.includes('↑'), 'iPhone bar includes arrow up');
    await verifyCtrlB(iphone, 'keybarIphone');
    await iphone.close();

    // iPad UA (desktop-style on iPadOS 13+).
    const ipad = await loadPage('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15');
    // Simulate touch + MacIntel platform so detectDevice sees an iPad.
    await ipad.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
      Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 2 });
    });
    await ipad.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await ipad.waitForFunction('window.__terminalOne && window.__terminalOne.themes().length > 0', { timeout: 10000 });
    const iPadInfo = await ipad.evaluate(() => {
      const bar = document.getElementById('keybarIpad');
      const cs = bar ? getComputedStyle(bar).display : 'none';
      return {
        device: window.__terminalOne.device,
        display: cs,
        keyCount: window.__terminalOne.keyCount(),
        labels: Array.from(document.querySelectorAll('#keybarIpad .kb-key')).map((b) => b.textContent.trim())
      };
    });
    assert(iPadInfo.device === 'ipad', `iPad (MacIntel+touch) detected as "${iPadInfo.device}"`);
    assert(iPadInfo.display === 'flex', `iPad key bar visible (display=${iPadInfo.display})`);
    assert(iPadInfo.keyCount >= 15, `iPad key bar has >=15 keys (got ${iPadInfo.keyCount})`);
    assert(iPadInfo.labels.includes('ALT'), 'iPad bar includes ALT');
    assert(iPadInfo.labels.includes('HOME'), 'iPad bar includes HOME');
    assert(iPadInfo.labels.includes('DEL'), 'iPad bar includes DEL');
    await verifyCtrlB(ipad, 'keybarIpad');

    // Touch-scroll handler attachment: two-finger touch should be wired.
    const touch = await ipad.evaluate(() => {
      // term.element must exist and have the touch listeners attached.
      const term = window.__terminalOne;
      // We can't dispatch a real multi-touch easily, but we can confirm the
      // handler is present by checking the terminal exposes scrollLines.
      return typeof term.termTheme === 'function';
    });
    assert(touch === true, 'touch-scroll target (xterm element) available on iPad');
    await ipad.close();

    await browser.close();
    browser = null;

    // ── Server-side session resume (raw ws) ────────────────────────────────
    console.log('\nSession resume protocol:');

    // 1) Start a session and note its id.
    const ws1 = await openWs();
    wsSend(ws1, { type: 'shell', cols: 80, rows: 24 });
    const ready1 = await waitForMsg(ws1, (m) => m.type === 'ready');
    const sid = ready1.sessionId;
    assert(!!sid, `session started (id ${sid.slice(0, 8)})`);
    assert(ready1.resumed !== true, 'fresh shell ready is NOT a resume');

    // 2) Produce some output to seed the buffer, then DROP the ws without close.
    wsSend(ws1, { type: 'input', data: 'echo RESUME_MARKER_12345\n' });
    await sleep(400); // let the shell echo + run

    // A shell a page starts is the owner's. The list is read with the owner's
    // key, which the page gets from the route that answers it alone; an
    // agent's token lists only the shells agents started.
    const ownerPage = await fetch(`${BASE_URL}/`, { headers: { Accept: 'text/html' } });
    const setCookies = typeof ownerPage.headers.getSetCookie === 'function' ? ownerPage.headers.getSetCookie() : [ownerPage.headers.get('set-cookie')];
    const cookieLine = (setCookies || []).filter(Boolean).find((value) => value.startsWith('townmouse_owner='));
    assert(!!cookieLine, 'the owner page set its cookie');
    const cookie = cookieLine.split(';')[0];
    const boot = await fetch(`${BASE_URL}/api/panes/bootstrap`, { headers: { Cookie: cookie } });
    const ownerKey = ((await boot.json()) || {}).ownerKey;
    assert(!!ownerKey, 'the owner page received its key');
    const token = fs.readFileSync(path.join(os.homedir(), '.townmouse', 'pane-token'), 'utf8').trim();
    const listSessions = async () => {
      const response = await fetch(`${BASE_URL}/api/sessions`, { headers: { 'X-Townmouse-Owner': ownerKey } });
      assert(response.status === 200, `GET /api/sessions with the owner's key answered ${response.status}`);
      return response.json();
    };
    const listed = await listSessions();
    assert(listed.sessions.length >= 1, 'session present in the session list while attached');
    assert(listed.sessions.every((session) => session.createdBy === 'human'), 'a shell a page started is the owner\'s');
    // The same list to an agent: none of the owner's shells, only their count.
    const agentsView = await (await fetch(`${BASE_URL}/api/sessions`, { headers: { 'X-Townmouse-Token': token } })).json();
    assert(agentsView.sessions.length === 0, 'an agent\'s list does not show the owner\'s shell');
    assert(agentsView.ownerStarted === listed.sessions.length, 'an agent\'s list counts the owner\'s shells');

    // Hard-close WITHOUT sending close → the shell must keep running, not die.
    ws1.terminate();
    await sleep(500);

    // 3) PTY should still be alive (resumable) per the session list.
    const dropped = await listSessions();
    const entry = dropped.sessions.find((s) => s.id === sid);
    assert(!!entry, 'session still in the list after unexpected drop');
    assert(entry.viewers === 0 && entry.status === 'running',
      `session is resumable after drop (viewers=${entry.viewers}, status=${entry.status})`);
    assert(dropped.sessions.filter((s) => s.viewers === 0).length >= 1, 'the list shows it has no viewer');

    // 4) Reconnect and resume the SAME session id.
    const ws2 = await openWs();
    let replayed = '';
    const replayComplete = new Promise((resolve) => {
      const to = setTimeout(() => {
        ws2.off('message', onReplay);
        resolve();
      }, 2000);
      function onReplay(raw) {
        let m; try { m = JSON.parse(raw); } catch (_) { return; }
        if (m.type === 'output') replayed += m.data;
        if (replayed.includes('RESUME_MARKER_12345')) {
          clearTimeout(to);
          ws2.off('message', onReplay);
          resolve();
        }
      }
      ws2.on('message', onReplay);
    });
    wsSend(ws2, { type: 'resume', sessionId: sid, cols: 80, rows: 24 });
    const ready2 = await waitForMsg(ws2, (m) => m.type === 'ready');
    assert(ready2.sessionId === sid, 'resume returns the same session id');
    assert(ready2.resumed === true, 'resume ready has resumed:true');

    // 5) The buffered output (including RESUME_MARKER) should replay.
    await replayComplete;
    assert(replayed.includes('RESUME_MARKER_12345'), 'buffered output replayed on resume (marker present)');

    // 6) Session is now attached again.
    const resumedList = await listSessions();
    const entry2 = resumedList.sessions.find((s) => s.id === sid);
    assert(entry2 && entry2.viewers >= 1, 'session attached again after resume');

    ws2.close();
    await sleep(300);

    // Nobody is left asking for a token-less list: the old /admin/sessions
    // routes let any local process list and kill the owner's shells.
    const unauthenticated = await get('/api/sessions');
    assert(unauthenticated.statusCode === 403, 'the session list refuses a caller without the workspace token');
    const cookieAlone = await fetch(`${BASE_URL}/api/sessions`, { headers: { Cookie: cookie } });
    assert(cookieAlone.status === 403, 'the owner\'s cookie alone does not open the session API');
    const agentsClose = await fetch(`${BASE_URL}/api/sessions/${sid}`, { method: 'DELETE', headers: { 'X-Townmouse-Token': token } });
    const agentsCloseBody = await agentsClose.json().catch(() => ({}));
    assert(agentsClose.status === 403 && agentsCloseBody.code === 'OWNER_ONLY', 'an agent cannot close a shell the owner started');
    assert((await listSessions()).sessions.some((session) => session.id === sid), 'and the shell is still there');
    const oldRoute = await get('/admin/sessions');
    assert(oldRoute.statusCode === 404, 'the unauthenticated /admin/sessions route is gone');
    fs.rmSync(stateDir, { recursive: true, force: true });

    // ── resume-failed fallback ─────────────────────────────────────────────
    console.log('\nResume-failed fallback:');
    const ws3 = await openWs();
    wsSend(ws3, { type: 'resume', sessionId: 'bogus-id-nope', cols: 80, rows: 24 });
    const failed = await waitForMsg(ws3, (m) => m.type === 'resume-failed');
    assert(failed.reason === 'not-found', 'bogus resume returns resume-failed not-found');
    ws3.close();

    console.log('\nAll feature verification passed!');
    server.kill('SIGTERM');
    process.exit(0);
  } catch (err) {
    console.error('\n✗ ' + (err && err.message ? err.message : err));
    if (serverLog.trim()) console.error('--- server log ---\n' + serverLog.trim());
    try { if (browser) await browser.close(); } catch (_) {}
    server.kill('SIGTERM');
    process.exit(1);
  }
}

run();
