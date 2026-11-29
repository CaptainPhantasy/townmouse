'use strict';

/*
 * No password value ever leaves a page in a result.
 *
 *   node tests/password-results.test.cjs
 *
 * Starts its own sign-in page on 127.0.0.1:11612 and the app on
 * 127.0.0.1:11376 with a throwaway home, then reads and drives the password
 * field through every route that returns something a page reported: the
 * catalog, the summary, the content, the snapshot, the result of a click, of
 * typing, of setting by ref and by position, and a wait. It also proves the
 * field still fills. An agent's own pane is used, so this holds whatever an
 * agent has been given; the pane-access tests repeat it on a pane the owner
 * granted.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { PAGE_PASSWORD, startSignInFixture, passwordAudit, ensure, sha256, sleep } = require('./helpers/sign-in-fixture.cjs');

const ROOT = path.join(__dirname, '..');
const APP_PORT = Number(process.env.PASSWORD_RESULTS_PORT || 11376);
const FIXTURE_PORT = Number(process.env.PASSWORD_RESULTS_FIXTURE_PORT || 11612);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const API = `${BASE}/api/panes`;
const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}/`;

const results = [];
let appLog = '';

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

function client(headers, base = API) {
  return async (method, route, body) => {
    const response = await fetch(base + route, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(40000)
    });
    const text = await response.text();
    let data = text;
    try { data = JSON.parse(text); } catch (_) { /* keep text */ }
    return { status: response.status, data, text };
  };
}

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-password-results-'));
  const fixture = await startSignInFixture(FIXTURE_PORT);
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
    const asAgent = client({ 'X-Townmouse-Token': token });

    let browserPaneId = '';
    await check('an agent opens a browser pane on a page with a password field', async () => {
      const tab = await asAgent('POST', '/tabs', { title: 'Password results' });
      ensure(tab.status === 200, 'tab create failed', tab.data);
      const pane = await asAgent('POST', `/tabs/${tab.data.id}/panes`, { kind: 'browser', url: FIXTURE });
      ensure(pane.status === 200, 'browser pane create failed', pane.data);
      browserPaneId = pane.data.id;
      await sleep(1200);
    });

    await check('no route brings a password value back: catalog, summary, content, snapshot, click, type, set, wait', async () => {
      const read = await passwordAudit(asAgent, browserPaneId, 'agent pane');
      ensure(read >= 12, 'the audit should have read every route', read);
    });

    await check('typing a password through the API still fills the field on the page', async () => {
      const elements = await asAgent('GET', `/panes/${browserPaneId}/browser/elements`);
      const password = elements.data.elements.find((element) => element.name === 'Password' && element.tag === 'input');
      const go = elements.data.elements.find((element) => element.name === 'Sign in' && element.tag === 'button');
      const secret = `filled-${Math.random().toString(36).slice(2, 10)}`;
      const typed = await asAgent('POST', `/panes/${browserPaneId}/browser/action`, { action: 'type', ref: password.ref, text: secret, replace: true });
      ensure(typed.status === 200 && typed.data.action.status === 'completed', 'typing failed', typed.data && typed.data.action);
      await asAgent('POST', `/panes/${browserPaneId}/browser/action`, { action: 'click', ref: go.ref });
      await sleep(900);
      const content = await asAgent('GET', `/panes/${browserPaneId}/browser/content`);
      ensure(String(content.data.text).includes(`digest ${sha256(secret)}`), 'the page did not receive what was typed', String(content.data.text).match(/digest [0-9a-f]*|not submitted/));
      ensure(!typed.text.includes(secret) && !content.text.includes(secret), 'the typed value came back', secret.slice(0, 6));
    });

    await check('the terminal surface\'s own action route never names a focused password field\'s value', async () => {
      // The single-browser workspace has its own owner key and per-tab tokens,
      // and its action route is the one that also reports the focused element.
      const page = await fetch(`${BASE}/panes.html`, { headers: { Accept: 'text/html' } });
      const cookie = page.headers.getSetCookie().find((value) => value.startsWith('townmouse_owner=')).split(';')[0];
      const surfaceBoot = await fetch(`${BASE}/api/browser/bootstrap`, { headers: { Cookie: cookie } });
      const surfaceKey = ((await surfaceBoot.json()) || {}).key;
      ensure(surfaceBoot.ok && typeof surfaceKey === 'string', 'the terminal surface did not hand the owner its key', surfaceBoot.status);
      const surfaceBase = `${BASE}/api/browser`;
      const asSurfaceOwner = client({ 'X-Workspace-Key': surfaceKey }, surfaceBase);
      const created = await asSurfaceOwner('POST', '', {});
      ensure(created.status === 200, 'the owner could not open a terminal-surface tab', created.data);
      const tabId = created.data.id;
      const loaded = await asSurfaceOwner('POST', `/${tabId}/action`, { action: 'navigate', url: FIXTURE });
      ensure(loaded.status === 200, 'the owner could not load the fixture', loaded.data);
      const catalogued = await asSurfaceOwner('GET', `/${tabId}/elements`);
      const password = (catalogued.data.elements || []).find((element) => element.name === 'Password' && element.tag === 'input');
      ensure(password && password.value === null && password.redacted === true, 'the catalog should redact the password field', password);
      // Give an agent control, as the owner would there, then act as that agent.
      await asSurfaceOwner('POST', `/${tabId}/permission`, { permission: 'control' });
      const access = await asSurfaceOwner('GET', `/${tabId}/access`);
      const asSurfaceAgent = client({ Authorization: `Bearer ${access.data.token}` }, surfaceBase);
      const { x, y, width, height } = password.box;
      const clicked = await asSurfaceAgent('POST', `/${tabId}/action`, { action: 'click', x: Math.round(x + width / 2), y: Math.round(y + height / 2) });
      ensure(clicked.status === 200, 'the agent could not click the field', clicked.data);
      ensure(clicked.data.focused && clicked.data.focused.tag === 'input' && clicked.data.focused.type === 'password',
        'the click should have focused the password field', clicked.data.focused);
      ensure(clicked.data.focused.value === null && clicked.data.focused.redacted === true, 'the focused password field should be redacted', clicked.data.focused);
      const typed = await asSurfaceAgent('POST', `/${tabId}/action`, { action: 'type', ref: password.ref, text: 'surface-typed-secret' });
      ensure(typed.status === 200 && typed.data.control.redacted === true && typed.data.control.value === null, 'the typed password should be redacted', typed.data.control);
      ensure(typed.data.focused.value === null && typed.data.focused.redacted === true, 'the focused element after typing should be redacted', typed.data.focused);
      const whole = JSON.stringify([clicked.data, typed.data]);
      ensure(!whole.includes(PAGE_PASSWORD) && !whole.includes('surface-typed-secret'), 'a password value came back on the terminal surface');
      await asSurfaceOwner('POST', `/${tabId}/permission`, { permission: 'private' });
      await asSurfaceOwner('DELETE', `/${tabId}`);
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
    fixture.close();
    fs.rmSync(home, { recursive: true, force: true });
  }

  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  for (const result of results.filter((entry) => !entry.ok)) console.log(`FAILED: ${result.name}`);
  console.log(`RESULT passed=${passed} total=${results.length} failures=${failed}`);
  if (failed) process.exitCode = 1;
})();
