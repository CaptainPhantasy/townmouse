'use strict';

/*
 * The owner's key is not handed to a program that makes ordinary requests.
 *
 *   node tests/owner-key.test.cjs
 *
 * Starts the app on 127.0.0.1:11376 with a throwaway home, then works as
 * three callers. A program that holds nothing and asks the way curl or Node's
 * fetch ask; a browser, sending the details a browser sets on a navigation and
 * on a page's own request (through http.request, which leaves them alone); and
 * an agent with the workspace token. The last check states, so that nobody
 * mistakes this for more than it is, what it takes to get past: a program that
 * sends a browser's details on purpose is not told apart from the page.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { navigationHeaders, pageHeaders, openOwnerPage, ownerCookie, OWNER_COOKIE } = require('./helpers/owner-page.cjs');

const ROOT = path.join(__dirname, '..');
const APP_PORT = Number(process.env.OWNER_KEY_PORT || 11376);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
let appLog = '';

function ensure(condition, message, detail) {
  if (condition) return;
  let shown = detail;
  try { shown = JSON.stringify(detail); } catch (_) { shown = String(detail); }
  throw new Error(`${message} | ${String(shown).slice(0, 400)}`);
}

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}\n  ${error.message}`);
  }
}

// A request with exactly the headers given, and nothing added. This is the
// "program" and the "browser" of this file: what it sends is what was said.
function raw(route, headers = {}, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: APP_PORT, path: route, method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = text;
        try { data = JSON.parse(text); } catch (_) { /* keep text */ }
        resolve({ status: response.statusCode, headers: response.headers, data, text });
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

// A refusal may say "the owner's key" in prose; it must not carry one as a field.
const NO_KEY_FIELD = /"(ownerKey|key|token)"\s*:/;
// The same headers with one left out entirely (a header set to undefined is
// not allowed on the wire).
const without = (headers, name) => Object.fromEntries(Object.entries(headers).filter(([key]) => key !== name));
const ownerCookieLine = (response) => (response.headers['set-cookie'] || []).find((line) => String(line).startsWith(`${OWNER_COOKIE}=`));
const handsAKey = (response) => response.status === 200 && typeof response.data.ownerKey === 'string';
const namesAgentSteps = (error) => /panes state/.test(error) && /panes pane request/.test(error);

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-owner-key-'));
  let app = null;
  try {
    app = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, HOME: home, PORT: String(APP_PORT), TOWNMOUSE_STATE_DIR: home, SHELL: '/bin/bash' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    app.stdout.on('data', (chunk) => { appLog += chunk.toString(); });
    app.stderr.on('data', (chunk) => { appLog += chunk.toString(); });
    let healthy = false;
    for (let i = 0; i < 200 && !healthy; i++) {
      try { healthy = (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) })).ok; } catch (_) { /* starting */ }
      if (!healthy) await sleep(150);
    }
    ensure(healthy, 'app did not become healthy', appLog.slice(-800));
    const token = fs.readFileSync(path.join(home, '.townmouse', 'pane-token'), 'utf8').trim();

    // ── 1. A program that holds nothing ─────────────────────────────────────
    await check('an ordinary request for an owner page gets the page and no owner cookie', async () => {
      for (const route of ['/panes.html', '/panes', '/', '/index.html']) {
        const plain = await raw(route, { Accept: 'text/html' });
        ensure(plain.status === 200 && !ownerCookieLine(plain), `${route}: asked for with an Accept header only, the page must come without the owner cookie`, { status: plain.status, setCookie: plain.headers['set-cookie'] });
        const bare = await raw(route, {});
        ensure(bare.status === 200 && !ownerCookieLine(bare), `${route}: asked for with nothing, no owner cookie`, bare.headers['set-cookie']);
      }
    });

    await check("Node's fetch cannot even ask as a navigation: it rewrites Sec-Fetch-Mode, and gets no cookie", async () => {
      // This is why the shared helper opens the page through http.request, and
      // why an agent built on fetch does not get the cookie by accident.
      const asked = navigationHeaders();
      const response = await fetch(`${BASE}/panes.html`, { headers: asked });
      await response.text();
      const line = (response.headers.getSetCookie ? response.headers.getSetCookie() : []).find((value) => value.startsWith(`${OWNER_COOKIE}=`));
      ensure(response.status === 200 && !line, 'a fetch that asks for Sec-Fetch-Mode: navigate must not be handed the cookie', response.status);
    });

    await check('with nothing, the bootstrap is refused, hands over no key, and names an agent\'s next steps', async () => {
      for (const route of ['/api/panes/bootstrap', '/api/browser/bootstrap']) {
        const refused = await raw(route);
        ensure(refused.status === 403, `${route}: nothing presented should be refused`, refused.status);
        ensure(refused.data && refused.data.code === 'OWNER_PAGE_REQUIRED', `${route}: the refusal should carry its code`, refused.data);
        ensure(namesAgentSteps(refused.data.error), `${route}: the refusal should name what an agent does instead`, refused.data.error);
        ensure(!NO_KEY_FIELD.test(refused.text), `${route}: no key in the refusal`, refused.text.slice(0, 200));
      }
    });

    await check('the refusal for a request with no browser details says which browsers are too old', async () => {
      const refused = await raw('/api/panes/bootstrap');
      ensure(/Chrome 76/.test(refused.data.error) && /Safari 16\.4/.test(refused.data.error) && /Firefox 90/.test(refused.data.error), 'a person with an old browser is told what to use', refused.data.error);
    });

    // ── 2. The browser's first half: the navigation ─────────────────────────
    let cookie = '';

    await check('the cookie is handed to a navigation, and to nothing that is not one', async () => {
      const navigations = [
        ['a typed address or a link from another app', { ...navigationHeaders() }],
        ['arriving from the terminal surface', { ...navigationHeaders(), 'Sec-Fetch-Site': 'same-origin' }],
        ['a document opened through a service worker', without({ ...navigationHeaders(), 'Sec-Fetch-Dest': 'empty' }, 'Sec-Fetch-User')],
        ['an app that loads it without a user gesture', without(navigationHeaders(), 'Sec-Fetch-User')]
      ];
      for (const [label, headers] of navigations) {
        const response = await raw('/panes.html', headers);
        const line = ownerCookieLine(response);
        ensure(response.status === 200 && line, `${label}: the navigation should be handed the cookie`, { status: response.status, setCookie: response.headers['set-cookie'] });
        ensure(/HttpOnly/i.test(line) && /SameSite=Strict/i.test(line), `${label}: the cookie keeps its flags`, line);
      }
      cookie = ownerCookieLine(await raw('/panes.html', navigationHeaders())).split(';')[0];
      const notNavigations = [
        ['no Sec-Fetch-Mode at all', { Accept: 'text/html' }],
        ['Sec-Fetch-Mode: cors', { Accept: 'text/html', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'same-origin' }],
        ['Sec-Fetch-Mode: no-cors', { 'Sec-Fetch-Mode': 'no-cors' }],
        ['Sec-Fetch-Mode: same-origin', { 'Sec-Fetch-Mode': 'same-origin' }],
        ['Sec-Fetch-Mode: navigate spelt differently', { 'Sec-Fetch-Mode': 'Navigate' }],
        ['a navigation carrying an Authorization header', { ...navigationHeaders(), Authorization: `Bearer ${token}` }]
      ];
      for (const [label, headers] of notNavigations) {
        const response = await raw('/panes.html', headers);
        ensure(!ownerCookieLine(response), `${label}: must not be handed the cookie`, response.headers['set-cookie']);
      }
      const elsewhere = await raw('/health', navigationHeaders());
      ensure(!ownerCookieLine(elsewhere), 'the cookie is minted on the owner pages only', elsewhere.headers['set-cookie']);
      const posted = await raw('/panes.html', navigationHeaders(), { method: 'POST' });
      ensure(!ownerCookieLine(posted), 'only a GET is a navigation here', posted.headers['set-cookie']);
    });

    // ── 3. The browser's second half: the page's own request ────────────────
    await check('a bootstrap with the cookie but without the page\'s own mark is refused, and hands over no key', async () => {
      const cases = [
        ['the cookie and nothing else', { Cookie: cookie }],
        ['the cookie and Sec-Fetch-Site: none', { Cookie: cookie, 'Sec-Fetch-Site': 'none' }],
        ['the cookie and Sec-Fetch-Site: same-site', { Cookie: cookie, 'Sec-Fetch-Site': 'same-site' }]
      ];
      for (const route of ['/api/panes/bootstrap', '/api/browser/bootstrap']) {
        for (const [label, headers] of cases) {
          const refused = await raw(route, headers);
          ensure(refused.status === 403, `${route}, ${label}: should be refused`, refused.status);
          ensure(refused.data && refused.data.code === 'NOT_FROM_OWNER_PAGE', `${route}, ${label}: the refusal should say the request was not the page's own`, refused.data);
          ensure(namesAgentSteps(refused.data.error), `${route}, ${label}: the refusal names an agent's next steps`, refused.data.error);
          ensure(!NO_KEY_FIELD.test(refused.text), `${route}, ${label}: no key in the refusal`, refused.text.slice(0, 200));
        }
        // A cross-site request is turned away before it reaches the bootstrap,
        // by the request boundary. Which layer refuses it does not matter.
        const crossSite = await raw(route, { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' });
        ensure(crossSite.status === 403 && !NO_KEY_FIELD.test(crossSite.text), `${route}, Sec-Fetch-Site: cross-site: refused with no key`, { status: crossSite.status });
      }
    });

    await check('a bootstrap carrying an agent token is refused even with the page\'s proof', async () => {
      for (const route of ['/api/panes/bootstrap', '/api/browser/bootstrap']) {
        const refused = await raw(route, pageHeaders(cookie, { Authorization: `Bearer ${token}` }));
        ensure(refused.status === 403 && refused.data.code === 'AGENT_TOKEN', `${route}: an agent token is refused`, refused.data);
        ensure(!NO_KEY_FIELD.test(refused.text), `${route}: no key in the refusal`, refused.text.slice(0, 200));
      }
    });

    // ── 4. The owner's page gets through ────────────────────────────────────
    await check('the owner\'s page, a navigation then its own request, is given its keys on both workspaces', async () => {
      const opened = await openOwnerPage(BASE);
      ensure(opened.cookie, 'a navigation should be handed the cookie', opened);
      const pane = await fetch(`${BASE}/api/panes/bootstrap`, { headers: pageHeaders(opened.cookie) });
      const boot = await pane.json();
      ensure(pane.status === 200 && typeof boot.ownerKey === 'string' && boot.ownerKey.length >= 32, 'the pane workspace should hand the owner key', { status: pane.status, keys: Object.keys(boot) });
      ensure(boot.state.viewer === 'owner', 'the state is the owner\'s view', boot.state && boot.state.viewer);
      const browser = await fetch(`${BASE}/api/browser/bootstrap`, { headers: pageHeaders(opened.cookie) });
      const surface = await browser.json();
      ensure(browser.status === 200 && typeof surface.key === 'string' && surface.key.length >= 32, 'the single-browser workspace should hand its key', { status: browser.status, keys: Object.keys(surface) });
      ensure(surface.key !== boot.ownerKey, 'the two owner keys are different keys');
    });

    // ── 5. What it takes to get past, stated ────────────────────────────────
    await check('stated plainly: a program that sends a browser\'s details on purpose is given the key', async () => {
      // Nothing that looks only at an HTTP request can tell such a program
      // from the owner's page. The security notes say so; this check makes
      // sure the claim stays exact. If this ever fails, update the notes.
      const imitation = await raw('/panes.html', navigationHeaders());
      const taken = ownerCookieLine(imitation).split(';')[0];
      const pane = await raw('/api/panes/bootstrap', pageHeaders(taken));
      ensure(handsAKey(pane), 'a deliberate imitation of the navigation and the page\'s request is not told apart (the documented limit)', { status: pane.status });
    });

    await check('so a keyless program on ordinary requests cannot reach a Private pane of the owner\'s', async () => {
      // The owner, as a browser: a tab with a terminal, and a private line in it.
      const opened = await openOwnerPage(BASE);
      const asOwner = async (method, route, body) => {
        const response = await fetch(`${BASE}/api/panes${route}`, {
          method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), 'X-Townmouse-Owner': (await (await fetch(`${BASE}/api/panes/bootstrap`, { headers: pageHeaders(opened.cookie) })).json()).ownerKey },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: response.status, data: await response.json().catch(() => null) };
      };
      const tab = (await asOwner('POST', '/tabs', { title: 'Private work' })).data;
      const pane = (await asOwner('POST', `/tabs/${tab.id}/panes`, { kind: 'terminal' })).data;
      await sleep(1500);
      const marker = `PRIVATE-${Math.random().toString(36).slice(2, 10)}`;
      await asOwner('POST', `/panes/${pane.id}/input`, { data: `echo ${marker}\r` });
      await sleep(900);
      const own = await asOwner('GET', `/panes/${pane.id}/text`);
      ensure(own.status === 200 && String(own.data.text).includes(marker), 'the owner typed a private line', own);

      // The program, exactly as the reported probe works: the page with an
      // Accept header through fetch, then the bootstrap with whatever it got.
      const page = await fetch(`${BASE}/panes.html`, { headers: { Accept: 'text/html' } });
      const got = (page.headers.getSetCookie ? page.headers.getSetCookie() : []).map((line) => line.split(';')[0]).join('; ');
      const boot = await fetch(`${BASE}/api/panes/bootstrap`, { headers: { Cookie: got } });
      const payload = await boot.json().catch(() => ({}));
      ensure(boot.status === 403 && typeof payload.ownerKey !== 'string', 'the program is not handed an owner key', { status: boot.status });
      const withNothing = { 'X-Townmouse-Owner': (payload && payload.ownerKey) || '' };
      const read = await raw(`/api/panes/panes/${pane.id}/text`, withNothing);
      const typed = await raw(`/api/panes/panes/${pane.id}/input`, { ...withNothing, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, { method: 'POST', body: JSON.stringify({ data: 'echo FROM-OUTSIDE\r' }) });
      ensure(read.status === 403 && typed.status === 403, 'it can neither read the pane nor type into it', { read: read.status, typed: typed.status });
      ensure(!read.text.includes(marker), 'the private line is not in its answer', read.text.slice(0, 120));
      await sleep(600);
      const again = await asOwner('GET', `/panes/${pane.id}/text`);
      ensure(!/FROM-OUTSIDE/.test(String(again.data.text)), 'nothing from outside reached the owner\'s terminal');
      await asOwner('DELETE', `/tabs/${tab.id}`);
    });
  } catch (error) {
    results.push({ name: 'setup', ok: false });
    console.log(`FAIL setup\n  ${error.message}\n${appLog.slice(-1200)}`);
  } finally {
    if (app && app.exitCode === null && app.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { app.kill('SIGKILL'); } catch (_) { /* gone */ } resolve(); }, 8000);
        app.once('exit', () => { clearTimeout(timer); resolve(); });
        try { app.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
      });
    }
    fs.rmSync(home, { recursive: true, force: true });
  }

  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  for (const result of results.filter((entry) => !entry.ok)) console.log(`FAILED: ${result.name}`);
  console.log(`RESULT passed=${passed} total=${results.length} failures=${failed}`);
  if (failed) process.exitCode = 1;
})();
