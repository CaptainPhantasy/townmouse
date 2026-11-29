'use strict';

/*
 * The picture of a browser page: fast while a person can see it, next to
 * nothing while they cannot, and never more work than the server allows.
 *
 * Owner's request of 2026-11-28: the picture rate should be "higher when being
 * viewed by a human user and lower when not being viewed". Before the change a
 * pane asked for a new picture once a second for ever, each one a 65 to 85 ms
 * capture, whether or not anyone could see the pane (a tab in the background
 * included), and a click's picture reached the screen about 250 ms after the
 * click.
 *
 * The bounds are ratios and generous limits, not this machine's speed, so the
 * test means the same on a slower runner. What is measured on this Mac (Chrome
 * 158, Apple M4) is noted beside each bound.
 */

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const APP_PORT = Number(process.env.BROWSER_PICTURE_PORT || 11611);
const FIXTURE_PORT = Number(process.env.BROWSER_PICTURE_FIXTURE_PORT || 11415);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const FIXTURE_BASE = `http://127.0.0.1:${FIXTURE_PORT}`;
const TOKEN_HEADER = 'X-Townmouse-Token';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = { passed: 0, total: 0, failures: [] };
const measurements = {};

async function check(name, run) {
  results.total += 1;
  const started = Date.now();
  try {
    await run();
    results.passed += 1;
    console.log(`PASS ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    results.failures.push(name);
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

// ── pages the panes will show ────────────────────────────────────────────────
// "animated" repaints about sixty times a second, like a page that scrolls,
// plays or animates, and has a button to click through the picture. "still"
// changes only when its button is pressed.
const ANIMATED = `<!doctype html><html><head><meta charset="utf-8"><title>animated</title></head>
<body style="margin:0;background:#101820;color:#e8eef6;font:48px ui-monospace,monospace">
<div id="tick" style="padding:40px">00000</div>
<button id="hit" style="position:absolute;left:120px;top:130px;width:220px;height:64px;font:22px system-ui">press</button>
<script>
let n=0;(function loop(){n+=1;document.getElementById('tick').textContent=String(n%100000).padStart(5,'0');requestAnimationFrame(loop)})();
let pressed=0;document.getElementById('hit').addEventListener('click',()=>{pressed+=1;document.title='pressed '+pressed});
</script>
</body></html>`;
const STILL = `<!doctype html><html><head><meta charset="utf-8"><title>still</title></head>
<body style="margin:0;background:#fff;color:#111;font:20px system-ui">
<button id="hit" style="position:absolute;left:40px;top:40px;width:240px;height:90px;font:22px system-ui">press</button>
<div id="out" style="position:absolute;left:40px;top:200px;width:1100px;font:40px monospace"></div>
<script>let n=0;document.getElementById('hit').addEventListener('click',()=>{n+=1;document.getElementById('out').textContent='pressed '+n+' '+Math.random().toString(36).slice(2);document.title='still '+n});</script>
</body></html>`;

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url, FIXTURE_BASE).pathname; } catch (_) { /* default */ }
    if (pathname === '/favicon.ico') { res.statusCode = 204; res.end(); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (pathname === '/animated') { res.end(ANIMATED); return; }
    if (pathname === '/still') { res.end(STILL); return; }
    res.statusCode = 404;
    res.end('<!doctype html><title>not found</title>');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(FIXTURE_PORT, '127.0.0.1', () => resolve(server));
  });
}

// ── the app, with its own empty home folder ──────────────────────────────────
let appLog = '';
function startApp() {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(APP_PORT), TOWNMOUSE_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-picture-rate-')) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => { appLog += chunk.toString(); });
  child.stderr.on('data', (chunk) => { appLog += chunk.toString(); });
  return child;
}
async function waitForHealth(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) });
      if (response.status === 200 && (await response.json()).status === 'ok') return;
    } catch (_) { /* starting */ }
    await wait(150);
  }
  throw new Error('the app did not become healthy');
}
function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) { /* gone */ } }, 8000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

let ownerCookie = '';
let ownerKey = '';
async function request(method, route, { body, token, owner = false, timeoutMs = 30000 } = {}) {
  if (!ownerCookie) {
    const page = await fetch(`${BASE}/panes.html`, { headers: { Accept: 'text/html' } });
    const cookies = typeof page.headers.getSetCookie === 'function' ? page.headers.getSetCookie() : [page.headers.get('set-cookie')];
    const line = (cookies || []).filter(Boolean).find((value) => value.startsWith('townmouse_owner='));
    if (!line) throw new Error('the owner page did not set its cookie');
    ownerCookie = line.split(';')[0];
  }
  const headers = {};
  if (token) headers[TOKEN_HEADER] = token;
  else if (owner) {
    // What the owner's page holds: its key for this server run, handed over by
    // the route that answers the page alone.
    if (!ownerKey) {
      const boot = await fetch(`${BASE}/api/panes/bootstrap`, { headers: { Cookie: ownerCookie } });
      ownerKey = ((await boot.json()) || {}).ownerKey;
      if (!ownerKey) throw new Error('the owner page did not receive its key');
    }
    headers['X-Townmouse-Owner'] = ownerKey;
  } else headers.Cookie = ownerCookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const started = Date.now();
  const response = await fetch(BASE + route, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch (_) { /* keep the text */ }
  return { status: response.status, body: parsed, ms: Date.now() - started };
}

const isPicture = (answer) => answer && answer.status === 200 && answer.body && answer.body.changed === true && typeof answer.body.image === 'string' && answer.body.image.length > 200;

// The viewer's own loop, as the page runs it: one request at a time, each
// waiting for the next picture. Counts the pictures that came in `ms`.
async function viewFor(paneId, token, ms) {
  const started = Date.now();
  const until = started + ms;
  let since = -1;
  let pictures = 0;
  let requests = 0;
  // The last request may run past the window; the time it took is counted.
  while (Date.now() < until) {
    const answer = await request('GET', `/api/panes/panes/${paneId}/browser/snapshot?watch=1&since=${since}&wait=500`, { token });
    requests += 1;
    if (isPicture(answer)) { pictures += 1; since = answer.body.seq; }
  }
  return { pictures, requests, seconds: (Date.now() - started) / 1000 };
}

// In the viewer's page: count every picture put on screen. These run inside the
// page, so they use only their own arguments and what they find there.
function countPictures(selector) {
  window.__pictureTimes = [];
  const image = document.querySelector(selector);
  if (!image) return false;
  new MutationObserver((changes) => {
    for (const change of changes) if (change.attributeName === 'src') window.__pictureTimes.push(performance.now());
  }).observe(image, { attributes: true, attributeFilter: ['src'] });
  return true;
}
function picturesSince(mark) {
  return (window.__pictureTimes || []).filter((time) => time >= mark).length;
}
const waitForPicture = (page, mark, timeout = 20000) => page.waitForFunction(
  (from) => (window.__pictureTimes || []).some((time) => time > from), { timeout, polling: 50 }, mark
);

(async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-picture-rate-browser-'));
  let fixture = null;
  let app = null;
  let browser = null;
  try {
    fixture = await startFixtureServer();
    app = startApp();
    await waitForHealth();
    const { token } = (await request('GET', '/api/panes/bootstrap')).body;
    const animated = `${FIXTURE_BASE}/animated`;
    const still = `${FIXTURE_BASE}/still`;

    // A workspace tab that the page will open on: a browser pane first, then
    // three terminals, so that on a phone the browser pane can be scrolled out
    // of the window.
    const tab = (await request('POST', '/api/panes/tabs', { token, body: { title: 'Pictures', createdBy: 'agent' } })).body;
    const browserPane = (await request('POST', `/api/panes/tabs/${tab.id}/panes`, { token, body: { kind: 'browser', url: animated, createdBy: 'agent', title: 'Moving' } })).body;
    for (let i = 0; i < 3; i++) {
      await request('POST', `/api/panes/tabs/${tab.id}/panes`, { token, body: { kind: 'terminal', createdBy: 'agent', title: `Shell ${i + 1}` } });
    }
    await request('POST', '/api/panes/active', { token, body: { tabId: tab.id } });
    // A still page of its own, for checks that need a page that does not change.
    const stillTab = (await request('POST', '/api/panes/tabs', { token, body: { title: 'Still', createdBy: 'agent' } })).body;
    const stillBrowser = (await request('POST', `/api/panes/tabs/${stillTab.id}/panes`, { token, body: { kind: 'browser', url: still, createdBy: 'agent' } })).body;
    await wait(600);

    // ── 1. The server, asked the way a viewer asks ────────────────────────────
    await check('a still page: one picture for a first look, then no picture at all', async () => {
      const first = await request('GET', `/api/panes/panes/${stillBrowser.id}/browser/snapshot?watch=1&since=-1&wait=1500`, { token });
      assert(isPicture(first), `the first look brings a picture (got ${JSON.stringify(first.body).slice(0, 200)})`);
      assert(Number.isInteger(first.body.seq), 'the picture carries a sequence number');
      assert.deepStrictEqual([first.body.width, first.body.height], [1280, 800], 'the picture is labelled with its own pixel size');
      const again = await request('GET', `/api/panes/panes/${stillBrowser.id}/browser/snapshot?watch=1&since=${first.body.seq}&wait=1200`, { token });
      assert.strictEqual(again.body.changed, false, `nothing changed, so nothing is said to have changed (${JSON.stringify(again.body).slice(0, 160)})`);
      assert.strictEqual(again.body.image, undefined, 'no picture is sent when the page did not change');
      assert.strictEqual(again.body.seq, first.body.seq, 'the sequence number did not move');
      assert(again.ms >= 1000, `the request waited for a picture before answering (${again.ms} ms)`);
      assert.strictEqual(again.body.held, true, 'the server says it held the request');
      measurements.firstLookMs = first.ms;
      measurements.stillWaitMs = again.ms;
    });

    await check('a change made while a viewer is waiting is answered at once', async () => {
      const first = await request('GET', `/api/panes/panes/${stillBrowser.id}/browser/snapshot?watch=1&since=-1&wait=0`, { token });
      assert(isPicture(first), 'a picture to start from');
      const waiting = request('GET', `/api/panes/panes/${stillBrowser.id}/browser/snapshot?watch=1&since=${first.body.seq}&wait=4000`, { token });
      await wait(400); // the request is now waiting on the server
      const clicked = await request('POST', `/api/panes/panes/${stillBrowser.id}/browser/action`, { token, body: { action: 'click', x: 150, y: 80 } });
      assert.strictEqual(clicked.status, 200, 'the click was done');
      const answer = await waiting;
      assert(isPicture(answer), `the waiting request was answered with the picture of the click (${JSON.stringify(answer.body).slice(0, 160)})`);
      assert(answer.body.seq > first.body.seq, 'it is a new picture');
      // A picture is never held back for a title read; the next answer has it.
      const after = await request('GET', `/api/panes/panes/${stillBrowser.id}/browser/snapshot?watch=0`, { token });
      assert.strictEqual(after.body.title, 'still 1', 'the new title came with the next answer');
      // Locally the picture is in hand about 15 ms after the click returns.
      assert(answer.ms < 1200 + 2000, `answered long before its 4 s wait ran out (${answer.ms} ms)`);
      measurements.clickToPictureMs = answer.ms - 400 - clicked.ms;
    });

    await check('a pane nobody can see is asked about, not pictured', async () => {
      await wait(2000); // let the viewer's lease run out
      const heartbeat = await request('GET', `/api/panes/panes/${stillBrowser.id}/browser/snapshot?watch=0`, { token });
      assert.strictEqual(heartbeat.status, 200, 'answered');
      assert.strictEqual(heartbeat.body.image, undefined, 'a heartbeat carries no picture');
      assert.strictEqual(heartbeat.body.changed, false, 'and says nothing changed');
      assert.strictEqual(heartbeat.body.title, 'still 1', 'but the title is current');
      assert(typeof heartbeat.body.canGoBack === 'boolean', 'and so is the history');
      assert(heartbeat.ms < 1500, `a heartbeat does not wait (${heartbeat.ms} ms)`);
    });

    await check("an agent's observation works with nobody viewing, and does not keep a stream running", async () => {
      const observed = await request('GET', `/api/panes/panes/${stillBrowser.id}/browser/observe`, { token });
      assert.strictEqual(observed.status, 200, 'observe answered');
      assert(typeof observed.body.image === 'string' && observed.body.image.length > 200, 'with its own picture');
      assert(observed.body.observation && Number.isInteger(observed.body.observation.id), 'and an observation label');
      await request('POST', `/api/panes/panes/${stillBrowser.id}/browser/action`, { token, body: { action: 'click', x: 150, y: 80 } });
      const waited = await request('POST', `/api/panes/panes/${stillBrowser.id}/browser/wait`, { token, body: { title: 'still 2', timeout: 5000 } });
      assert.strictEqual(waited.body.matched, true, 'wait saw the change');
      // On the animated pane: a viewer stops. A moment later an agent observes
      // and acts, twice. None of that may keep a stream of pictures running:
      // the picture count (which a heartbeat reports without starting one) must
      // not move while only the agent is at work.
      assert(isPicture(await request('GET', `/api/panes/panes/${browserPane.id}/browser/snapshot?watch=1&since=-1&wait=1000`, { token })), 'a picture before leaving');
      await wait(2200); // longer than the viewer's lease
      const left = (await request('GET', `/api/panes/panes/${browserPane.id}/browser/snapshot?watch=0`, { token })).body.seq;
      for (let i = 0; i < 2; i++) {
        const seen = await request('GET', `/api/panes/panes/${browserPane.id}/browser/observe`, { token });
        assert(typeof seen.body.image === 'string', 'the agent observed the animated page');
        await request('POST', `/api/panes/panes/${browserPane.id}/browser/action`, { token, body: { action: 'hover', x: 10, y: 10 } });
        await wait(700);
      }
      const right = (await request('GET', `/api/panes/panes/${browserPane.id}/browser/snapshot?watch=0`, { token })).body.seq;
      assert.strictEqual(right, left, `pictures while only an agent was at work: ${right - left} (the stream must be off when nobody is watching)`);
      const back = await request('GET', `/api/panes/panes/${browserPane.id}/browser/snapshot?watch=1&since=${left}&wait=0`, { token });
      assert(isPicture(back), 'and becoming viewed brings a picture at once');
    });

    await check('one animated pane, viewed: many pictures a second', async () => {
      const { pictures, seconds } = await viewFor(browserPane.id, token, 4000);
      const rate = pictures / seconds;
      // Locally 29 to 30 a second. The ceiling is 30; a slow runner may reach less.
      assert(rate >= 5, `${rate.toFixed(1)} pictures a second while viewed (expected about 30)`);
      assert(rate <= 40, `${rate.toFixed(1)} pictures a second: not above the ceiling`);
      measurements.onePanePerSecond = Math.round(rate * 10) / 10;
    });

    await check('four animated panes, viewed: each keeps a share and the total stays under its ceiling', async () => {
      const tab4 = (await request('POST', '/api/panes/tabs', { token, body: { title: 'Four', createdBy: 'agent' } })).body;
      const panes = [];
      for (let i = 0; i < 4; i++) {
        panes.push((await request('POST', `/api/panes/tabs/${tab4.id}/panes`, { token, body: { kind: 'browser', url: animated, createdBy: 'agent' } })).body);
      }
      await wait(500);
      const counts = await Promise.all(panes.map((pane) => viewFor(pane.id, token, 5000)));
      const rates = counts.map((count) => count.pictures / count.seconds);
      const total = rates.reduce((a, b) => a + b, 0);
      // Locally 11 to 12.5 each, 45 to 49 together. The ceiling is 48 together.
      for (const rate of rates) assert(rate >= 2, `each pane keeps a share (${rates.map((r) => r.toFixed(1)).join(', ')} a second)`);
      for (const rate of rates) assert(rate <= 40, `no pane is above its own ceiling (${rates.map((r) => r.toFixed(1)).join(', ')})`);
      assert(total <= 64, `${total.toFixed(1)} pictures a second together: under the all-panes ceiling (48)`);
      measurements.fourPanesPerSecond = rates.map((rate) => Math.round(rate * 10) / 10);
      await request('DELETE', `/api/panes/tabs/${tab4.id}`, { token });
    });

    await check("an agent's observation is answered promptly while a person is watching", async () => {
      const viewing = viewFor(browserPane.id, token, 3500);
      const times = [];
      for (let i = 0; i < 4; i++) {
        const observed = await request('GET', `/api/panes/panes/${browserPane.id}/browser/observe?elements=1`, { token });
        assert.strictEqual(observed.status, 200, 'observe answered');
        assert(typeof observed.body.image === 'string', 'with a picture');
        assert(Array.isArray(observed.body.elements), 'and the controls');
        times.push(observed.ms);
        await wait(150);
      }
      await viewing;
      // Locally 65 to 75 ms. It is never made to wait behind a viewer's pictures.
      assert(Math.max(...times) < 3000, `observations took ${times.join(', ')} ms while someone was watching`);
      measurements.observeWhileViewedMs = times;
    });

    await check('a picture is never taken while another is still out for the same pane', async () => {
      // Asked the way an agent or an old client asks (no `watch`), twelve at a
      // time, on a pane a viewer is watching: every one is answered with a picture.
      const viewing = viewFor(browserPane.id, token, 2500);
      const answers = await Promise.all(Array.from({ length: 12 }, () => request('GET', `/api/panes/panes/${browserPane.id}/browser/snapshot`, { token })));
      await viewing;
      for (const answer of answers) {
        assert.strictEqual(answer.status, 200, 'answered');
        assert(typeof answer.body.image === 'string' && answer.body.image.length > 200, 'with a picture taken for the caller');
        assert.deepStrictEqual([answer.body.width, answer.body.height], [answer.body.page.width, answer.body.page.height], 'labelled with its own size');
      }
    });

    // ── 2. The pane surface, used in a real browser ───────────────────────────
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const snapshotRequests = (page) => {
      const seen = [];
      page.on('request', (request) => { if (/\/browser\/snapshot/.test(request.url())) seen.push({ at: Date.now(), url: request.url() }); });
      return seen;
    };

    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const requests = snapshotRequests(page);
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.pane-browser .browser-image', { timeout: 30000 });
    assert(await page.evaluate(countPictures, '.pane-browser .browser-image'), 'the pane has a picture element');
    await waitForPicture(page, 0);
    // (One clock inside the page: performance.now(). One outside: Date.now().)

    await check('pane surface: a pane a person can see gets many pictures a second', async () => {
      const mark = await page.evaluate(() => performance.now());
      await wait(4000);
      const count = await page.evaluate(picturesSince, mark);
      const rate = count / 4;
      // Locally 29 a second. Before the change this was one.
      assert(rate >= 5, `${rate.toFixed(1)} pictures a second on screen (expected about 30)`);
      assert(rate <= 40, `${rate.toFixed(1)} pictures a second: not above the ceiling`);
      measurements.paneSurfacePerSecond = Math.round(rate * 10) / 10;
    });

    await check('pane surface: a click on the picture lands where the person sees it', async () => {
      const catalog = await request('GET', `/api/panes/panes/${browserPane.id}/browser/elements`, { token });
      const button = ((catalog.body && catalog.body.elements) || []).find((element) => element.role === 'button' && element.name === 'press');
      assert(button && button.box, `the page's button is in the catalog (${JSON.stringify(catalog.body).slice(0, 200)})`);
      // Where the middle of that button is drawn in the picture on screen.
      const point = await page.evaluate((box) => {
        const image = document.querySelector('.pane-browser .browser-image');
        const rect = image.getBoundingClientRect();
        const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
        return {
          x: rect.left + (rect.width - image.naturalWidth * scale) / 2 + (box.x + box.width / 2) * scale,
          y: rect.top + (rect.height - image.naturalHeight * scale) / 2 + (box.y + box.height / 2) * scale,
          picture: [image.naturalWidth, image.naturalHeight]
        };
      }, button.box);
      await page.mouse.click(point.x, point.y);
      const pressed = await request('POST', `/api/panes/panes/${browserPane.id}/browser/wait`, { token, body: { title: 'pressed 1', timeout: 5000 } });
      assert.strictEqual(pressed.body.matched, true,
        `the press reached the button the person was looking at (picture ${point.picture.join('x')}, button at ${Math.round(button.box.x)},${Math.round(button.box.y)} ${Math.round(button.box.width)}x${Math.round(button.box.height)})`);
      measurements.clickThroughPicture = { picture: point.picture.join('x'), button: [button.box.x, button.box.y, button.box.width, button.box.height].map(Math.round).join(',') };
    });

    let other = null;
    await check('pane surface: with the viewer\'s tab in the background the pictures stop, and come back at once in front', async () => {
      other = await browser.newPage();
      await other.bringToFront();
      await page.waitForFunction(() => document.visibilityState === 'hidden', { timeout: 5000 }).catch(() => {
        throw new Error('this Chrome keeps the first tab visible with a second one in front, so a hidden tab cannot be checked');
      });
      await wait(1200); // let the request that was waiting be let go
      const mark = Date.now();
      const pageMark = await page.evaluate(() => performance.now());
      await wait(4000);
      const asked = requests.filter((entry) => entry.at >= mark);
      const forPictures = asked.filter((entry) => /watch=1/.test(entry.url)).length;
      // Locally 0 requests for a picture and 1 heartbeat in 4 s. Before: 4 pictures, one a second, for ever.
      assert(forPictures <= 1, `${forPictures} requests for a picture in 4 s while nobody could see the tab`);
      assert(asked.length <= 3, `${asked.length} requests in 4 s while hidden (a heartbeat every few seconds at the most)`);
      const shown = await page.evaluate((mark) => (window.__pictureTimes || []).filter((time) => time >= mark).length, pageMark);
      assert.strictEqual(shown, 0, 'no picture was put on screen while the tab was hidden');
      measurements.paneSurfaceHiddenRequests4s = asked.length;
      // Back in front.
      const before = await page.evaluate(() => (window.__pictureTimes || []).length);
      await page.bringToFront();
      const back = await page.evaluate(() => performance.now());
      await waitForPicture(page, back, 5000);
      const after = await page.evaluate(() => window.__pictureTimes.length);
      assert(after > before, 'a picture came as soon as the tab was in front');
      const delay = await page.evaluate((back) => Math.round(window.__pictureTimes.find((time) => time > back) - back), back);
      // Locally 30 to 120 ms.
      assert(delay < 1500, `the first picture after becoming visible took ${delay} ms`);
      measurements.paneSurfaceReturnMs = delay;
      await other.close();
      other = null;
    });

    await check('pane surface: in another workspace tab the pane is not asked about at all, and it resumes on return', async () => {
      await wait(600);
      // Switched the way the page's own tab strip does it.
      const firstTab = (await request('GET', '/api/panes/state', { token })).body.activeTabId;
      const secondTab = (await request('POST', '/api/panes/tabs', { token, body: { title: 'Other', createdBy: 'agent' } })).body;
      // As the owner's page: an agent may not move the person between the
      // owner's tabs.
      await request('POST', '/api/panes/active', { owner: true, body: { tabId: secondTab.id } });
      await page.evaluate(() => window.__panes.refresh());
      await page.waitForFunction((id) => window.__panes.state().activeTabId === id, { timeout: 10000 }, secondTab.id);
      await wait(800);
      assert.strictEqual(await page.$('.pane-browser'), null, 'the pane is not on screen in the other tab');
      const mark = Date.now();
      await wait(3000);
      const asked = requests.filter((entry) => entry.at >= mark);
      assert.strictEqual(asked.length, 0, `${asked.length} requests for the pane's picture in 3 s while its tab is not the active one`);
      // Back to the first tab.
      await request('POST', '/api/panes/active', { owner: true, body: { tabId: firstTab } });
      await page.evaluate(() => window.__panes.refresh());
      await page.waitForSelector('.pane-browser .browser-image', { timeout: 10000 });
      const shown = await page.evaluate(countPictures, '.pane-browser .browser-image');
      assert(shown, 'the pane is back');
      await waitForPicture(page, 0, 5000);
    });

    await page.close();

    await check('pane surface, phone: a pane scrolled out of the window is not pictured until it is scrolled back', async () => {
      const phone = await browser.newPage();
      await phone.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      const phoneRequests = snapshotRequests(phone);
      await phone.goto(`${BASE}/panes.html`, { waitUntil: 'domcontentloaded' });
      await phone.waitForSelector('.pane-browser .browser-image', { timeout: 30000 });
      await phone.waitForFunction(() => document.querySelectorAll('.pane-terminal').length === 3, { timeout: 20000 });
      assert(await phone.evaluate(countPictures, '.pane-browser .browser-image'), 'the pane has a picture element');
      await waitForPicture(phone, 0);
      const grid = '.pane-grid';
      await phone.evaluate((selector) => { document.querySelector(selector).scrollTop = 100000; }, grid);
      await wait(1200);
      const out = await phone.evaluate(() => {
        const pane = document.querySelector('.pane-browser').getBoundingClientRect();
        return { bottom: pane.bottom, height: pane.height };
      });
      assert(out.bottom <= 0, `the browser pane is out of the window (its bottom edge is at ${out.bottom})`);
      const mark = Date.now();
      const phoneMark = await phone.evaluate(() => performance.now());
      await wait(3000);
      // Locally 0 or 1 request (a heartbeat every 3 s) and no picture. Before: 3 pictures, one a second.
      const asked = phoneRequests.filter((entry) => entry.at >= mark);
      assert(asked.length <= 2, `${asked.length} requests in 3 s while the pane is scrolled out of the window`);
      assert.strictEqual(asked.filter((entry) => /watch=1/.test(entry.url)).length, 0, 'none of them for a picture');
      const scrolledOutShown = await phone.evaluate((from) => (window.__pictureTimes || []).filter((time) => time >= from).length, phoneMark);
      assert.strictEqual(scrolledOutShown, 0, 'no picture was put on screen while the pane was scrolled out of the window');
      await phone.evaluate((selector) => { document.querySelector(selector).scrollTop = 0; }, grid);
      const back = await phone.evaluate(() => performance.now());
      await waitForPicture(phone, back, 5000);
      const delay = await phone.evaluate((back) => Math.round(window.__pictureTimes.find((time) => time > back) - back), back);
      assert(delay < 1500, `the first picture after scrolling back took ${delay} ms`);
      measurements.paneSurfaceScrolledBackMs = delay;
      await phone.close();
    });

    // ── 3. The terminal surface's Browser view ────────────────────────────────
    await check('terminal surface: the Browser view is pictured fast while seen, and not while hidden', async () => {
      const terminal = await browser.newPage();
      const terminalRequests = snapshotRequests(terminal);
      await terminal.setViewport({ width: 1440, height: 900 });
      await terminal.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
      await terminal.waitForSelector('#workspace-browser', { visible: true, timeout: 30000 });
      await terminal.click('#workspace-browser');
      await terminal.waitForSelector('#browser-url', { visible: true, timeout: 20000 });
      await wait(600);
      await terminal.evaluate(() => { window.__frameTimes = []; });
      await terminal.evaluate(() => {
        new MutationObserver((changes) => {
          for (const change of changes) if (change.attributeName === 'src') window.__frameTimes.push(performance.now());
        }).observe(document.querySelector('#browser-frame'), { attributes: true, attributeFilter: ['src'] });
      });
      await terminal.evaluate((url) => { document.querySelector('#browser-url').value = url; }, animated);
      await terminal.click('#browser-address button:last-child');
      await terminal.waitForFunction(() => (window.__frameTimes || []).length > 0, { timeout: 20000 });
      const mark = await terminal.evaluate(() => performance.now());
      await wait(4000);
      const count = await terminal.evaluate((mark) => window.__frameTimes.filter((time) => time > mark).length, mark);
      const rate = count / 4;
      // Locally 29 a second. Before the change this was one.
      assert(rate >= 5, `${rate.toFixed(1)} pictures a second in the Browser view (expected about 30)`);
      assert(rate <= 40, `${rate.toFixed(1)} pictures a second: not above the ceiling`);
      measurements.terminalSurfacePerSecond = Math.round(rate * 10) / 10;

      // Hide the view. Which control is on screen depends on the width.
      const hidden = await terminal.evaluate(() => {
        const control = [...document.querySelectorAll('#hide-browser-compact, #hide-browser, #workspace-terminal')].find((element) => element.offsetParent !== null);
        if (!control) return false;
        control.click();
        return true;
      });
      assert(hidden, 'a hide control is on screen');
      await terminal.waitForFunction(() => document.querySelector('.browser-surface').hidden, { timeout: 5000 });
      await wait(1000);
      const hiddenMark = Date.now();
      await wait(3000);
      const hiddenAsked = terminalRequests.filter((entry) => entry.at >= hiddenMark);
      assert.strictEqual(hiddenAsked.length, 0, `${hiddenAsked.length} requests for a picture in 3 s with the Browser view hidden`);
      // Show it again.
      await terminal.click('#workspace-browser');
      const shown = await terminal.evaluate(() => performance.now());
      await terminal.waitForFunction((shown) => (window.__frameTimes || []).some((time) => time > shown), { timeout: 5000 }, shown);
      const delay = await terminal.evaluate((shown) => Math.round(window.__frameTimes.find((time) => time > shown) - shown), shown);
      assert(delay < 1500, `the first picture after showing the view took ${delay} ms`);
      measurements.terminalSurfaceShownMs = delay;

      // The view shown, the tab in the background.
      other = await browser.newPage();
      await other.bringToFront();
      await terminal.waitForFunction(() => document.visibilityState === 'hidden', { timeout: 5000 });
      await wait(1200);
      const backgroundMark = Date.now();
      const terminalMark = await terminal.evaluate(() => performance.now());
      await wait(3000);
      const backgroundAsked = terminalRequests.filter((entry) => entry.at >= backgroundMark);
      assert.strictEqual(backgroundAsked.length, 0, `${backgroundAsked.length} requests for a picture in 3 s with the viewer's tab in the background`);
      const backgroundShown = await terminal.evaluate((mark) => window.__frameTimes.filter((time) => time > mark).length, terminalMark);
      assert.strictEqual(backgroundShown, 0, 'no picture was put on screen while the tab was in the background');
      await other.close();
      other = null;
      await terminal.close();
    });

    await check('no script error in either surface', async () => {
      assert.deepStrictEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
    });

    // ── 4. The server's own bookkeeping, read directly ────────────────────────
    await check('pictures are taken one at a time for a pane, and the stream keeps to its pace', async () => {
      const express = require('express');
      const { installBrowserWorkspace } = require('../src/browser-workspace');
      const workspace = installBrowserWorkspace(express());
      try {
        const created = await workspace.create('agent', animated);
        const pageOfTab = workspace.get(created.id).page;
        // Count what goes to Chrome for this page: screenshots asked for one by
        // one (never two at once), and the stream's pictures against the
        // acknowledgements that let them come (about one each once running).
        // A stream that was told to stop owes nothing for what it had out, and
        // in its first 300 ms Chrome sends a few pictures whatever is done.
        const tally = { captures: 0, maxCaptures: 0, frames: 0, acks: 0 };
        const stream = { on: false, startedAt: 0 };
        const settled = () => stream.on && Date.now() - stream.startedAt > 300;
        const createSession = pageOfTab.createCDPSession.bind(pageOfTab);
        pageOfTab.createCDPSession = async (...args) => {
          const client = await createSession(...args);
          const send = client.send.bind(client);
          client.send = (method, ...rest) => {
            if (method === 'Page.captureScreenshot') {
              tally.captures += 1;
              tally.maxCaptures = Math.max(tally.maxCaptures, tally.captures);
              return send(method, ...rest).finally(() => { tally.captures -= 1; });
            }
            if (method === 'Page.screencastFrameAck' && settled()) tally.acks += 1;
            if (method === 'Page.stopScreencast') stream.on = false;
            if (method === 'Page.startScreencast') { stream.on = true; stream.startedAt = Date.now(); }
            return send(method, ...rest);
          };
          const listen = client.on.bind(client);
          let counting = false;
          client.on = (event, listener) => {
            // The counter is added once, whoever listens for the pictures.
            if (event === 'Page.screencastFrame' && !counting) {
              counting = true;
              listen(event, () => { if (settled()) tally.frames += 1; });
            }
            return listen(event, listener);
          };
          return client;
        };
        // A viewer watching on its own: the stream runs steadily.
        await viewForDirect(workspace, created.id, 2500);
        // Locally 1.05 to 1.1 pictures for each acknowledgement. If holding an
        // acknowledgement did nothing, two would come for each (60 a second).
        assert(tally.acks > 10, `the stream was running (${tally.acks} acknowledgements)`);
        const perAck = tally.frames / tally.acks;
        assert(perAck <= 1.5, `${perAck.toFixed(2)} stream pictures for each acknowledgement: the pace holds`);
        measurements.streamPicturesPerAck = Math.round(perAck * 100) / 100;
        // Then, while the viewer keeps watching, twelve pictures asked for one
        // by one, the way an agent or an old client asks.
        const viewing = viewForDirect(workspace, created.id, 2500);
        viewing.catch(() => { /* reported through `viewing` below, or the pane is closing */ });
        const asked = await Promise.all(Array.from({ length: 12 }, () => workspace.snapshot(created.id)));
        await viewing;
        for (const answer of asked) assert(typeof answer.image === 'string', 'each picture asked for was taken');
        assert.strictEqual(tally.maxCaptures, 1, `at most one screenshot at a time for the pane (saw ${tally.maxCaptures})`);
      } finally {
        await workspace.closeAll();
      }
    });
  } catch (error) {
    results.total += 1;
    results.failures.push('the test could not run');
    console.error('FAIL browser picture rate: the test could not run:', error.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopChild(app);
    if (fixture) await new Promise((resolve) => fixture.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
    if (results.failures.length && appLog) console.error(appLog.slice(-1500));
  }
  console.log('MEASURED ' + JSON.stringify(measurements));
  console.log(`RESULT passed=${results.passed} total=${results.total} failures=${results.failures.length}`);
  if (results.failures.length) process.exitCode = 1;
})();

// The viewer's loop against the workspace object itself (no HTTP).
async function viewForDirect(workspace, id, ms) {
  const until = Date.now() + ms;
  let since = -1;
  while (Date.now() < until) {
    const answer = await workspace.snapshot(id, { viewer: { watch: true, since, wait: 500 } });
    if (answer && answer.changed) since = answer.seq;
  }
}
