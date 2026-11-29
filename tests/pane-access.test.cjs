'use strict';

/*
 * Who may do what on the pane surface, and what a page may give back.
 *
 *   node tests/pane-access.test.cjs
 *
 * Starts its own sign-in page on 127.0.0.1:11612 and the app on
 * 127.0.0.1:11376 with a throwaway home, then works as the two callers the
 * server knows: the owner's page (its key, from the cookie-proven bootstrap)
 * and an agent (the workspace token alone, and the real CLI). Nothing here
 * reads or writes the caller's own home.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const APP_PORT = Number(process.env.PANE_ACCESS_PORT || 11376);
const FIXTURE_PORT = Number(process.env.PANE_ACCESS_FIXTURE_PORT || 11612);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const API = `${BASE}/api/panes`;
const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}/`;
const CLI = path.join(ROOT, 'scripts', 'panes');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The sign-in page, its password, and the audit that proves no route brings
// the value back are shared with the password-results test.
const { PAGE_PASSWORD, startSignInFixture, passwordAudit } = require('./helpers/sign-in-fixture.cjs');

const results = [];
let appLog = '';

function ensure(condition, message, detail) {
  if (condition) return;
  let text = message;
  if (detail !== undefined) {
    let shown;
    try { shown = JSON.stringify(detail); } catch (_) { shown = String(detail); }
    text += ` | ${String(shown).slice(0, 400)}`;
  }
  throw new Error(text);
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

function startApp(home) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    // HOME is the throwaway folder too: the workspace token lives under it.
    env: { ...process.env, HOME: home, PORT: String(APP_PORT), TOWNMOUSE_STATE_DIR: home, SHELL: '/bin/bash' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => { appLog += chunk.toString(); });
  child.stderr.on('data', (chunk) => { appLog += chunk.toString(); });
  return child;
}

async function waitHealth() {
  for (let i = 0; i < 200; i++) {
    try {
      const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch (_) { /* still starting */ }
    await sleep(150);
  }
  throw new Error(`app did not become healthy\n${appLog.slice(-1500)}`);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) { /* gone */ } resolve(); }, 8000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

// A real page navigation mints the owner cookie; the bootstrap hands the page
// its key. Before the fix the page was handed the agents' token, and this
// falls back to presenting it so the same setup runs on either server.
async function ownerSession() {
  const page = await fetch(`${BASE}/panes.html`, { headers: { Accept: 'text/html' } });
  const setCookies = typeof page.headers.getSetCookie === 'function' ? page.headers.getSetCookie() : [page.headers.get('set-cookie')];
  const line = (setCookies || []).find((value) => value.startsWith('townmouse_owner='));
  ensure(line, 'owner page did not set the owner cookie');
  const cookie = line.split(';')[0];
  const response = await fetch(`${API}/bootstrap`, { headers: { Cookie: cookie } });
  const boot = await response.json();
  ensure(response.ok, 'bootstrap failed', boot);
  const headers = boot.ownerKey
    ? { 'X-Townmouse-Owner': boot.ownerKey }
    : { 'X-Townmouse-Token': boot.token, Cookie: cookie };
  return { boot, cookie, token: boot.token, ownerKey: boot.ownerKey || '', headers };
}

function client(headers) {
  return async (method, route, body, { raw = false, timeoutMs = 40000 } = {}) => {
    const response = await fetch(API + route, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (raw) return response;
    const text = await response.text();
    let data = text;
    try { data = JSON.parse(text); } catch (_) { /* keep text */ }
    return { status: response.status, data, text };
  };
}

function runCli(args, token, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, TOWNMOUSE_API: API, TOWNMOUSE_TOKEN: token, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });
}

const paneIn = (state, paneId) => {
  for (const tab of state.tabs || []) {
    const pane = (tab.panes || []).find((candidate) => candidate.id === paneId);
    if (pane) return pane;
  }
  return null;
};

// Read one server-sent event from an output stream, then hand back the reader
// so a test can learn when the server ends the stream.
async function openStream(call, paneId, headers) {
  const response = await call('GET', `/panes/${paneId}/stream?since=0`, undefined, { raw: true });
  if (response.status !== 200) { await response.text(); return { status: response.status }; }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (let i = 0; i < 50 && !text.includes('\n\n'); i++) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return { status: 200, reader, text, headers };
}

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-pane-access-'));
  const fixture = await startSignInFixture(FIXTURE_PORT);
  let app = null;
  try {
    app = startApp(home);
    await waitHealth();
    const owner = await ownerSession();
    const asOwner = client(owner.headers);
    const asAgent = client({ 'X-Townmouse-Token': owner.token });

    // ── 1. Who is asking ────────────────────────────────────────────────────
    let token = owner.token;

    await check('bootstrap hands the page a key of its own, not the agents\' token', async () => {
      ensure(typeof owner.ownerKey === 'string' && owner.ownerKey.length >= 32, 'bootstrap did not return an owner key', Object.keys(owner.boot));
      ensure(owner.ownerKey !== token, 'the page key must not be the workspace token');
    });

    await check('a key names its caller: the page is the owner, the token is an agent, anything else is refused with a code', async () => {
      const page = await asOwner('GET', '/state');
      ensure(page.status === 200 && page.data.viewer === 'owner', 'the page key should be the owner', page.data);
      const agent = await asAgent('GET', '/state');
      ensure(agent.status === 200 && agent.data.viewer === 'agent', 'the token should be an agent', agent.data);
      for (const [name, headers] of [['wrong key', { 'X-Townmouse-Owner': '0'.repeat(64) }], ['wrong token', { 'X-Townmouse-Token': 'nonsense' }], ['no key', {}]]) {
        const refused = await client(headers)('GET', '/state');
        ensure(refused.status === 403 && refused.data.code === 'UNKNOWN_KEY', `${name} should be refused with UNKNOWN_KEY`, refused);
      }
    });

    await check('an agent cannot bootstrap the owner page', async () => {
      const withToken = await fetch(`${API}/bootstrap`, { headers: { Authorization: `Bearer ${token}` } });
      ensure(withToken.status === 403, 'an Authorization header must not bootstrap', withToken.status);
      const bare = await fetch(`${API}/bootstrap`);
      ensure(bare.status === 403, 'a request with no owner capability must not bootstrap', bare.status);
    });

    await check('whose tab or pane it is comes from the key that asks, never from the body', async () => {
      const byAgent = await asAgent('POST', '/tabs', { title: 'Agent says human', createdBy: 'human' });
      ensure(byAgent.status === 200 && byAgent.data.createdBy === 'agent', 'an agent tab must be the agent\'s whatever the body says', byAgent.data);
      const byOwner = await asOwner('POST', '/tabs', { title: 'Owner says agent', createdBy: 'agent' });
      ensure(byOwner.status === 200 && byOwner.data.createdBy === 'human', 'an owner tab must be the owner\'s whatever the body says', byOwner.data);
      const paneByAgent = await asAgent('POST', `/tabs/${byAgent.data.id}/panes`, { kind: 'terminal', createdBy: 'human' });
      ensure(paneByAgent.status === 200 && paneByAgent.data.createdBy === 'agent', 'a pane an agent opens is the agent\'s', paneByAgent.data);
      const paneByOwner = await asOwner('POST', `/tabs/${byOwner.data.id}/panes`, { kind: 'terminal', createdBy: 'agent' });
      ensure(paneByOwner.status === 200 && paneByOwner.data.createdBy === 'human', 'a pane the owner opens is the owner\'s', paneByOwner.data);
      await asOwner('DELETE', `/tabs/${byOwner.data.id}`);
      await asOwner('DELETE', `/tabs/${byAgent.data.id}`);
    });

    // ── 2. The person opens a tab with a terminal and a browser pane ────────
    const tab = (await asOwner('POST', '/tabs', { title: 'Mine' })).data;
    const personTabId = tab.id;
    const personTerminal = (await asOwner('POST', `/tabs/${personTabId}/panes`, { kind: 'terminal', title: 'My shell' })).data;
    const personBrowser = (await asOwner('POST', `/tabs/${personTabId}/panes`, { kind: 'browser', url: FIXTURE, title: 'My sign-in' })).data;
    const termId = personTerminal.id;
    const browserId = personBrowser.id;
    ensure(personTerminal.createdBy === 'human' && personBrowser.createdBy === 'human', 'the owner\'s panes should be the owner\'s');
    await sleep(2500);
    const marker = `PERSON_ONLY_${crypto.randomBytes(4).toString('hex')}`;
    const planted = await asOwner('POST', `/panes/${termId}/command`, { command: `echo ${marker}` });
    ensure(planted.status === 200 && String(planted.data.output).includes(marker), 'the owner could not type in their own terminal', planted.data);

    // Every route an agent can name on one of the owner's panes, with the
    // level it needs and what the owner alone may do.
    const TERMINAL_ROUTES = [
      ['GET', `/panes/${termId}/text`, undefined, 'view'],
      ['GET', `/panes/${termId}/read?since=0`, undefined, 'view'],
      ['GET', `/panes/${termId}/wait?match=NO_SUCH_TEXT&timeout=100`, undefined, 'view'],
      ['POST', `/panes/${termId}/input`, { data: 'echo hi\r' }, 'control'],
      ['POST', `/panes/${termId}/keys`, { keys: ['enter'] }, 'control'],
      ['POST', `/panes/${termId}/command`, { command: 'echo hi', waitMs: 50 }, 'control'],
      ['POST', `/panes/${termId}/jobs`, { command: 'echo hi', wait: false }, 'control'],
      ['POST', `/panes/${termId}/status`, { state: 'working' }, 'control'],
      ['POST', `/panes/${termId}/start`, { cols: 80, rows: 24 }, 'control'],
      ['POST', `/panes/${termId}/resize`, { cols: 90, rows: 24 }, 'owner'],
      ['DELETE', `/panes/${termId}`, undefined, 'owner']
    ];
    const BROWSER_ROUTES = [
      ['GET', `/panes/${browserId}/browser/snapshot`, undefined, 'view'],
      ['GET', `/panes/${browserId}/browser/observe?elements=1`, undefined, 'view'],
      ['GET', `/panes/${browserId}/browser/elements`, undefined, 'view'],
      ['GET', `/panes/${browserId}/browser/content`, undefined, 'view'],
      ['POST', `/panes/${browserId}/browser/wait`, { text: 'NO_SUCH_TEXT', timeout: 100 }, 'view'],
      ['POST', `/panes/${browserId}/url`, { url: FIXTURE }, 'control'],
      ['POST', `/panes/${browserId}/browser/action`, { action: 'reload' }, 'control'],
      ['POST', `/panes/${browserId}/browser/reopen`, {}, 'control'],
      ['POST', `/panes/${browserId}/browser/dialog`, { action: 'dismiss' }, 'control'],
      ['POST', `/panes/${browserId}/browser/sizing`, { mode: 'fit' }, 'control'],
      ['POST', `/panes/${browserId}/resize`, { width: 900, height: 700 }, 'owner'],
      ['DELETE', `/panes/${browserId}`, undefined, 'owner']
    ];
    // The survey leaves out only what a success would change on the owner's pane
    // (a job, a status, an address); the "work lands" check covers those at Allow
    // control. Resizing is the owner's at every level, so it is always surveyed.
    const SIDE_EFFECT_ROUTES = new Set([`POST /panes/${termId}/jobs`, `POST /panes/${termId}/status`, `POST /panes/${browserId}/url`]);

    async function survey(level) {
      const seen = [];
      for (const [method, route, body, need] of [...TERMINAL_ROUTES, ...BROWSER_ROUTES]) {
        if (SIDE_EFFECT_ROUTES.has(`${method} ${route}`)) continue;
        seen.push({ method, route, need, ...(await asAgent(method, route, body)) });
      }
      // The routes that speak about the tab or the workspace as a whole.
      seen.push({ method: 'POST', route: '/active', need: 'owner', ...(await asAgent('POST', '/active', { tabId: personTabId, paneId: termId })) });
      seen.push({ method: 'POST', route: `/tabs/${personTabId}/reorder`, need: 'owner', ...(await asAgent('POST', `/tabs/${personTabId}/reorder`, { paneId: termId, index: 1 })) });
      seen.push({ method: 'DELETE', route: `/tabs/${personTabId}`, need: 'owner', ...(await asAgent('DELETE', `/tabs/${personTabId}`)) });
      seen.push({ method: 'POST', route: `/panes/${termId}/permission`, need: 'owner', ...(await asAgent('POST', `/panes/${termId}/permission`, { permission: 'control' })) });
      return seen;
    }
    const refusedCode = (need, level) => (need === 'owner' ? 'OWNER_ONLY' : level === 'private' ? 'PANE_PRIVATE' : 'PANE_VIEW_ONLY');
    const assertSurvey = (seen, level) => {
      const wrong = seen.filter((entry) => {
        const allowed = level === 'control' ? entry.need !== 'owner' : level === 'view' ? entry.need === 'view' : false;
        if (allowed) return entry.status === 403;
        return entry.status !== 403 || entry.data.code !== refusedCode(entry.need, level);
      });
      ensure(wrong.length === 0, `at ${level}, these routes answered wrongly`, wrong.map((entry) => `${entry.method} ${entry.route} -> ${entry.status} ${entry.data && entry.data.code}`));
    };

    await check('Private: every route on the person\'s terminal and browser pane refuses an agent, each with its reason', async () => {
      const seen = await survey('private');
      assertSurvey(seen, 'private');
    });

    await check('Private: the refusals carry nothing of the pane, and the panes are still there', async () => {
      const state = (await asOwner('GET', '/state')).data;
      ensure(paneIn(state, termId) && paneIn(state, browserId), 'a refused close must not close', state.tabs.map((t) => t.title));
      ensure([termId, browserId].every((id) => paneIn(state, id).agentAccess.level === 'private'), 'a refused grant must not grant', paneIn(state, termId).agentAccess);
      const before = paneIn(state, termId);
      const seen = await survey('private');
      ensure(seen.every((entry) => !entry.text.includes(marker) && !entry.text.includes(PAGE_PASSWORD)), 'a refusal carried the person\'s terminal text or the page password', seen.filter((entry) => entry.text.includes(marker)));
      const status = (await asOwner('GET', '/state')).data;
      ensure(paneIn(status, termId).agentState === before.agentState, 'a refused status report changed the pane');
    });

    await check('Private: an agent\'s view of the pane is an empty shape (no title, address, folder or status)', async () => {
      const state = (await asAgent('GET', '/state')).data;
      const term = paneIn(state, termId);
      const browser = paneIn(state, browserId);
      ensure(term && browser, 'the agent should still see that the panes exist', state.tabs);
      for (const [name, pane] of [['terminal', term], ['browser', browser]]) {
        ensure(pane.redacted === true && pane.createdBy === 'human', `${name} pane should be marked redacted`, pane);
        ensure(pane.agentAccess && pane.agentAccess.level === 'private' && pane.agentAccess.label === 'Private', `${name} pane should say Private`, pane);
        for (const field of ['title', 'url', 'cwd', 'status', 'programStatus', 'agentState', 'command', 'active', 'sizing', 'cols']) {
          ensure(!(field in pane), `${name} pane leaked "${field}"`, pane);
        }
      }
      const whole = JSON.stringify(state);
      ensure(!whole.includes(marker) && !whole.includes('My shell') && !whole.includes('My sign-in') && !whole.includes(FIXTURE), 'the agent\'s state carried the person\'s titles, address or terminal text', whole.slice(0, 300));
      const owner = (await asOwner('GET', '/state')).data;
      ensure(paneIn(owner, termId).title === 'My shell' && paneIn(owner, browserId).url.startsWith(FIXTURE), 'the owner should still see everything', paneIn(owner, browserId));
    });

    await check('the owner uses their own panes freely: reads, writes, a stream, a resize, and the control says why', async () => {
      const text = await asOwner('GET', `/panes/${termId}/text`);
      ensure(text.status === 200 && text.text.includes(marker), 'the owner could not read their own terminal', text.status);
      const typed = await asOwner('POST', `/panes/${termId}/input`, { data: 'echo OWNER_TYPED\r' });
      ensure(typed.status === 200, 'the owner could not type in their own terminal', typed.data);
      const stream = await openStream(asOwner, termId);
      ensure(stream.status === 200 && /data: /.test(stream.text), 'the owner could not stream their own terminal', stream.status);
      await stream.reader.cancel();
      const resized = await asOwner('POST', `/panes/${termId}/resize`, { cols: 100, rows: 30 });
      ensure(resized.status === 200 && resized.data.cols === 100, 'the owner could not resize their own pane', resized.data);
      const snap = await asOwner('GET', `/panes/${browserId}/browser/snapshot`);
      ensure(snap.status === 200 && typeof snap.data.image === 'string', 'the owner could not see their own page', snap.status);
    });

    // ── 3. View only ────────────────────────────────────────────────────────
    await check('only the owner sets the grant, and it takes both words and values from the terminal surface', async () => {
      for (const level of ['view', 'control', 'private']) {
        const set = await asOwner('POST', `/panes/${termId}/permission`, { permission: level });
        ensure(set.status === 200 && paneIn(set.data, termId).agentAccess.level === level, `setting ${level} failed`, set.data && set.data.error);
      }
      const bad = await asOwner('POST', `/panes/${termId}/permission`, { permission: 'constructor' });
      ensure(bad.status === 400, 'an unknown level must be refused', bad);
      const back = await asOwner('POST', `/panes/${termId}/permission`, { permission: 'view' });
      ensure(back.status === 200 && paneIn(back.data, termId).agentAccess.label === 'View only', 'setting view failed', back.data && back.data.error);
      const browserSet = await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'view' });
      ensure(browserSet.status === 200 && paneIn(browserSet.data, browserId).agentAccess.level === 'view', 'setting view on the browser pane failed', browserSet.data && browserSet.data.error);
    });

    await check('View only: an agent reads the terminal and the page and cannot move either', async () => {
      const seen = await survey('view');
      assertSurvey(seen, 'view');
    });

    await check('View only: what an agent reads is real, and the pane now shows its title, address and folder', async () => {
      const text = await asAgent('GET', `/panes/${termId}/text`);
      ensure(text.status === 200 && text.text.includes(marker), 'the agent should read the terminal at View only', text.status);
      const raw = await asAgent('GET', `/panes/${termId}/read?since=0`);
      ensure(raw.status === 200 && typeof raw.data.data === 'string', 'the agent should read the raw buffer at View only', raw.status);
      const stream = await openStream(asAgent, termId);
      ensure(stream.status === 200 && /data: /.test(stream.text), 'the agent should stream at View only', stream.status);
      await stream.reader.cancel();
      const waited = await asAgent('GET', `/panes/${termId}/wait?match=NO_SUCH_TEXT&timeout=150`);
      ensure(waited.status === 200 && waited.data.matched === false, 'a wait should answer at View only', waited.data);
      const snap = await asAgent('GET', `/panes/${browserId}/browser/snapshot`);
      ensure(snap.status === 200 && typeof snap.data.image === 'string', 'the agent should see the page at View only', snap.status);
      ensure(snap.data.permission === 'view' && snap.data.kind === 'human', 'the snapshot should tell the same truth as the pane', { kind: snap.data.kind, permission: snap.data.permission });
      const content = await asAgent('GET', `/panes/${browserId}/browser/content`);
      ensure(content.status === 200 && /Sign in/.test(content.data.text), 'the agent should read the page text at View only', content.status);
      const state = (await asAgent('GET', '/state')).data;
      const pane = paneIn(state, termId);
      ensure(pane.title === 'My shell' && typeof pane.cwd === 'string' && pane.agentAccess.label === 'View only' && !pane.redacted, 'a View only pane should be described in full', pane);
    });

    await check('View only: typing into the person\'s pane changed nothing', async () => {
      const before = (await asAgent('GET', `/panes/${termId}/read?since=0`)).data.data.length;
      await asAgent('POST', `/panes/${termId}/input`, { data: 'echo AGENT_GOT_IN\r' });
      await asAgent('POST', `/panes/${termId}/command`, { command: 'echo AGENT_GOT_IN', waitMs: 400 });
      await sleep(600);
      const after = (await asAgent('GET', `/panes/${termId}/read?since=0`)).data.data;
      ensure(!after.includes('AGENT_GOT_IN') && after.length - before < 400, 'a refused write reached the person\'s terminal', after.slice(before));
    });

    // ── 4. Allow control ────────────────────────────────────────────────────
    await check('Allow control: an agent drives the pane; ending, resizing and moving it stay the owner\'s', async () => {
      for (const id of [termId, browserId]) {
        const set = await asOwner('POST', `/panes/${id}/permission`, { permission: 'control' });
        ensure(set.status === 200 && paneIn(set.data, id).agentAccess.label === 'Allow control', 'setting control failed', set.data && set.data.error);
      }
      const seen = await survey('control');
      assertSurvey(seen, 'control');
    });

    await check('Allow control: the agent\'s work lands', async () => {
      const typed = await asAgent('POST', `/panes/${termId}/command`, { command: 'echo AGENT_RAN', waitMs: 400 });
      ensure(typed.status === 200 && /AGENT_RAN/.test(String(typed.data.output)), 'a typed line did not land', typed.data);
      const job = await asAgent('POST', `/panes/${termId}/jobs`, { command: 'echo AGENT_JOB' });
      ensure(job.status === 202 && job.data.status === 'completed' && /AGENT_JOB/.test(job.data.stdout), 'a tracked job did not run', job.data);
      const read = await asAgent('GET', `/panes/${termId}/jobs/${job.data.id}`);
      ensure(read.status === 200 && read.data.id === job.data.id, 'a job could not be read back', read.data);
      const status = await asAgent('POST', `/panes/${termId}/status`, { state: 'working', message: 'granted' });
      ensure(status.status === 200 && status.data.agentState === 'working', 'a status report did not land', status.data);
      const resized = await asOwner('GET', '/state');
      ensure(paneIn(resized.data, termId).cols === 100, 'a refused resize resized', paneIn(resized.data, termId).cols);
      const navigated = await asAgent('POST', `/panes/${browserId}/url`, { url: FIXTURE });
      ensure(navigated.status === 200 && navigated.data.url.startsWith(FIXTURE), 'the agent could not open an address with control', navigated.data && navigated.data.error);
      const reloaded = await asAgent('POST', `/panes/${browserId}/browser/action`, { action: 'reload' });
      ensure(reloaded.status === 200, 'the agent could not act on the page with control', reloaded.data && reloaded.data.action);
      const dialog = await asAgent('POST', `/panes/${browserId}/browser/dialog`, { action: 'dismiss' });
      ensure(dialog.status === 409, 'with control, a dialog with nothing to answer is a conflict, not a refusal', dialog);
      const sized = await asAgent('POST', `/panes/${browserId}/browser/sizing`, { mode: 'fixed', width: 1000, height: 700 });
      ensure(sized.status === 200 && sized.data.sizing === 'fixed', 'the agent could not set the page size with control', sized.data);
      await asAgent('POST', `/panes/${browserId}/browser/sizing`, { mode: 'fit' });
    });

    // ── 5. Taking it back ends what the agent holds ─────────────────────────
    await check('ending Allow control closes an agent\'s open output stream at once, and leaves the owner\'s open', async () => {
      const agentStream = await openStream(asAgent, termId);
      const ownerStream = await openStream(asOwner, termId);
      ensure(agentStream.status === 200 && ownerStream.status === 200, 'both streams should open', agentStream.status);
      const revoked = await asOwner('POST', `/panes/${termId}/permission`, { permission: 'private' });
      ensure(revoked.status === 200, 'the owner could not take the pane back', revoked.data && revoked.data.error);
      const agentEnded = await Promise.race([agentStream.reader.read().then(() => 'ended'), sleep(3000).then(() => 'still open')]);
      ensure(agentEnded === 'ended', 'the agent\'s stream was left open after the grant ended');
      const ownerState = await Promise.race([ownerStream.reader.read().then((value) => (value.done ? 'ended' : 'data')), sleep(1200).then(() => 'still open')]);
      ensure(ownerState !== 'ended', 'the owner\'s own stream was closed');
      await ownerStream.reader.cancel();
    });

    await check('ending the grant stops an agent\'s pending waits instead of answering them', async () => {
      await asOwner('POST', `/panes/${termId}/permission`, { permission: 'control' });
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'view' });
      const started = Date.now();
      const terminalWait = asAgent('GET', `/panes/${termId}/wait?match=NO_SUCH_TEXT&timeout=25000`);
      const browserWait = asAgent('POST', `/panes/${browserId}/browser/wait`, { text: 'NO_SUCH_TEXT', timeout: 25000 });
      await sleep(400);
      await asOwner('POST', `/panes/${termId}/permission`, { permission: 'private' });
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'private' });
      const [first, second] = await Promise.all([terminalWait, browserWait]);
      const elapsed = Date.now() - started;
      ensure(elapsed < 10000, `the waits took ${elapsed}ms`, elapsed);
      ensure(first.status === 403 && first.data.code === 'PANE_PRIVATE', 'the terminal wait should end in a refusal', first);
      ensure(second.status === 403 && second.data.code === 'PANE_PRIVATE', 'the browser wait should end in a refusal', second);
    });

    await check('a browser action queued behind a slow page is stopped when the grant ends', async () => {
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'control' });
      // Hold the page's queue with a slow load, then end the grant before the reload runs.
      const slow = asAgent('POST', `/panes/${browserId}/browser/action`, { action: 'navigate', url: `${FIXTURE}slow` });
      await sleep(120);
      const click = asAgent('POST', `/panes/${browserId}/browser/action`, { action: 'reload' });
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'private' });
      const [firstOutcome, secondOutcome] = await Promise.all([slow, click]);
      ensure(secondOutcome.status === 403 && secondOutcome.data.code === 'PANE_PRIVATE', 'the queued action ran after the grant ended', secondOutcome);
      ensure(firstOutcome.status !== 403 || firstOutcome.data.code === 'PANE_PRIVATE', 'unexpected answer for the first action', firstOutcome.data);
      // The pane is Private again: nothing an agent held on it still answers.
      const refused = await asAgent('GET', `/panes/${browserId}/browser/snapshot`);
      ensure(refused.status === 403, 'the pane should be Private again', refused);
    });

    // ── 6. The one honest way an agent asks ─────────────────────────────────
    await check('a refusal names the pane\'s level and the one command that asks for more', async () => {
      const read = await asAgent('GET', `/panes/${termId}/text`);
      ensure(/panes pane request p_[0-9a-f]+ --level view/.test(read.data.error), 'a Private refusal should name how to ask for View', read.data);
      await asOwner('POST', `/panes/${termId}/permission`, { permission: 'view' });
      const typed = await asAgent('POST', `/panes/${termId}/command`, { command: 'echo x' });
      ensure(typed.status === 403 && typed.data.code === 'PANE_VIEW_ONLY' && /--level control/.test(typed.data.error), 'a View only refusal should name how to ask for control', typed.data);
      await asOwner('POST', `/panes/${termId}/permission`, { permission: 'private' });
    });

    await check('an agent asks; the ask appears on the pane for the owner and in the agent\'s own state', async () => {
      const asked = await asAgent('POST', `/panes/${termId}/request-access`, { level: 'control', message: 'I need to run the tests in your terminal.' });
      ensure(asked.status === 200, 'the ask was refused', asked.data);
      ensure(asked.data.accessRequest && asked.data.accessRequest.level === 'control' && asked.data.accessRequest.message === 'I need to run the tests in your terminal.', 'the agent should see its own ask', asked.data);
      const owner = (await asOwner('GET', '/state')).data;
      const request = paneIn(owner, termId).accessRequest;
      ensure(request && request.level === 'control' && request.label === 'Allow control' && request.expiresAt - request.at === 300000, 'the owner should see the ask with its level and a five-minute life', request);
      ensure(paneIn(owner, termId).agentAccess.level === 'private', 'an ask must not grant anything', paneIn(owner, termId).agentAccess);
      const again = await asAgent('POST', `/panes/${termId}/request-access`, { level: 'control', message: 'asking twice' });
      ensure(again.status === 200 && again.data.accessRequest.at === asked.data.accessRequest.at, 'a repeated ask must not replace or stack the prompt', again.data.accessRequest);
      const lesser = await asAgent('POST', `/panes/${termId}/request-access`, { level: 'view' });
      ensure(lesser.status === 200 && lesser.data.accessRequest.level === 'control', 'a smaller ask while a larger waits changes nothing', lesser.data.accessRequest);
    });

    await check('"not now" leaves the grant alone, ends the ask, and nothing more is asked about that pane for a while', async () => {
      const declined = await asOwner('DELETE', `/panes/${termId}/request-access`);
      ensure(declined.status === 200 && declined.data.accessRequest === null && declined.data.agentAccess.level === 'private', '"not now" should clear the ask and keep the pane Private', declined.data);
      for (const level of ['control', 'view']) {
        const tooSoon = await asAgent('POST', `/panes/${termId}/request-access`, { level });
        ensure(tooSoon.status === 409 && tooSoon.data.code === 'DECLINED', `a ${level} ask at once should be refused`, tooSoon.data);
        ensure(/not now/.test(tooSoon.data.error), 'the refusal should say why', tooSoon.data.error);
      }
      // The owner setting a level is not a refusal to be asked: it is an answer.
      await asOwner('POST', `/panes/${termId}/permission`, { permission: 'private' });
      const otherPane = await asAgent('POST', `/panes/${browserId}/request-access`, { level: 'view' });
      ensure(otherPane.status === 200, 'another pane can still be asked about', otherPane.data);
      const withdrawn = await asAgent('DELETE', `/panes/${browserId}/request-access`);
      ensure(withdrawn.status === 200 && withdrawn.data.accessRequest === null, 'an agent should be able to withdraw its own ask', withdrawn.data);
      const ownerAsk = await asOwner('POST', `/panes/${browserId}/request-access`, { level: 'view' });
      ensure(ownerAsk.status === 403 && ownerAsk.data.code === 'AGENT_ONLY', 'the owner does not ask', ownerAsk.data);
      const badLevel = await asAgent('POST', `/panes/${browserId}/request-access`, { level: 'private' });
      ensure(badLevel.status === 400, 'a level that is not view or control is refused', badLevel);
      const forged = await asAgent('POST', `/panes/${browserId}/request-access`, { level: 'constructor' });
      ensure(forged.status === 400, 'a level that only looks like one is refused', forged);
    });

    await check('the CLI: a refusal says the command, the ask waits for the owner, and the answer sets the exit code', async () => {
      // The browser pane: it has not been asked about, so nothing is held back.
      const listed = await runCli(['pane', 'browser', 'elements', browserId], token);
      ensure(listed.code === 1 && /panes pane request/.test(listed.err), 'the CLI should pass the refusal and its recovery on', listed);
      const waiting = runCli(['pane', 'request', browserId, '--level', 'control', '--message', 'to press Sign in', '--timeout', '15000'], token);
      await sleep(1800);
      const shown = paneIn((await asOwner('GET', '/state')).data, browserId).accessRequest;
      ensure(shown && shown.message === 'to press Sign in', 'the owner did not see the CLI\'s ask', shown);
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'control' });
      const granted = await waiting;
      const grantedBody = JSON.parse(granted.out);
      ensure(granted.code === 0 && grantedBody.answered === 'granted' && grantedBody.agentAccess.level === 'control', 'a granted ask should exit 0', granted);
      const works = await runCli(['pane', 'browser', 'text', browserId], token);
      ensure(works.code === 0 && /Sign in/.test(JSON.parse(works.out).text), 'the agent should work in the pane it was given', works.err);
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'private' });
      const cancelled = await runCli(['pane', 'request', browserId, '--level', 'view', '--no-wait'], token);
      const cancelledBody = JSON.parse(cancelled.out);
      ensure(cancelled.code === 3 && cancelledBody.answered === 'waiting' && cancelledBody.accessRequest, 'an unanswered ask should exit 3 and show the ask', cancelled);
      const gone = await runCli(['pane', 'request', browserId, '--cancel'], token);
      ensure(gone.code === 0 && JSON.parse(gone.out).accessRequest === null, '--cancel should withdraw the ask', gone);
      const declinedRun = runCli(['pane', 'request', browserId, '--level', 'view', '--timeout', '15000'], token);
      await sleep(1500);
      await asOwner('DELETE', `/panes/${browserId}/request-access`);
      const declined = await declinedRun;
      ensure(declined.code === 5 && JSON.parse(declined.out).answered === 'declined', 'a declined ask should exit 5', declined);
    });

    // ── 7. An agent's own panes and the orchestrator flow ────────────────────
    let agentTab;
    let agentTerminal;
    let agentBrowser;

    await check('the seeded Orchestrator pane is the agents\' place: it says so, and the CLI works in it', async () => {
      const seeded = owner.boot.state.tabs[0].panes[0];
      ensure(seeded.title === 'Orchestrator' && seeded.kind === 'terminal', 'the seed should be the Orchestrator terminal', seeded);
      ensure(seeded.createdBy === 'agent' && seeded.agentAccess.level === 'control', 'the Orchestrator should be an agent pane with control', { createdBy: seeded.createdBy, agentAccess: seeded.agentAccess });
      const exec = await runCli(['pane', 'exec', seeded.id, '--', 'echo ORCHESTRATOR_OK'], token);
      ensure(exec.code === 0 && /ORCHESTRATOR_OK/.test(JSON.parse(exec.out).stdout || ''), 'pane exec should work in the Orchestrator pane', exec);
      const status = await runCli(['pane', 'status', seeded.id, '--state', 'working', '--message', 'starting'], token);
      ensure(status.code === 0 && JSON.parse(status.out).agentState === 'working', 'pane status should work in the Orchestrator pane', status);
      const read = await runCli(['pane', 'read', seeded.id, '--lines', '20'], token);
      ensure(read.code === 0 && typeof JSON.parse(read.out).text === 'string', 'pane read should work in the Orchestrator pane', read);
      // From inside a pane the id can be left out, which is how an orchestrator uses it.
      const inside = await runCli(['pane', 'exec', '--', 'echo INSIDE_PANE_OK'], token, { TOWNMOUSE_PANE_ID: seeded.id, TOWNMOUSE_TAB_ID: seeded.tabId });
      ensure(inside.code === 0 && /INSIDE_PANE_OK/.test(JSON.parse(inside.out).stdout || ''), 'pane exec without an id should work inside a pane', inside);
    });

    await check('the orchestrator flow: tab create, pane create, run, exec, read, wait, status, browser control, close', async () => {
      const created = await runCli(['tab', 'create', '--title', 'Orchestrated'], token);
      ensure(created.code === 0, 'tab create failed', created);
      agentTab = JSON.parse(created.out);
      ensure(agentTab.createdBy === 'agent', 'the agent\'s tab should say so', agentTab);
      const state = (await asOwner('GET', '/state')).data;
      ensure(state.activeTabId === personTabId, 'an agent tab must not steal the active tab', { active: state.activeTabId });
      const terminal = await runCli(['pane', 'create', '--tab', agentTab.id, '--kind', 'terminal'], token);
      const browser = await runCli(['pane', 'create', '--tab', agentTab.id, '--kind', 'browser', '--url', FIXTURE], token);
      ensure(terminal.code === 0 && browser.code === 0, 'pane create failed', { terminal: terminal.err, browser: browser.err });
      agentTerminal = JSON.parse(terminal.out);
      agentBrowser = JSON.parse(browser.out);
      ensure(agentTerminal.createdBy === 'agent' && agentBrowser.createdBy === 'agent', 'panes an agent opens are the agent\'s', { a: agentTerminal.createdBy, b: agentBrowser.createdBy });
      ensure(agentTerminal.agentAccess.level === 'control', 'an agent pane should say an agent has control', agentTerminal.agentAccess);
      await sleep(2000);
      const run = await runCli(['pane', 'run', agentTerminal.id, 'echo RAN_VIA_RUN'], token);
      ensure(run.code === 0 && /RAN_VIA_RUN/.test(JSON.parse(run.out).output || ''), 'pane run failed', run);
      const exec = await runCli(['pane', 'exec', agentTerminal.id, '--', 'sleep 0.2; echo EXEC_DONE'], token);
      ensure(exec.code === 0 && JSON.parse(exec.out).status === 'completed', 'pane exec failed', exec);
      // A wait looks at what comes after it starts, so it is started first.
      const waiting = runCli(['pane', 'wait', agentTerminal.id, '--match', 'WAIT_TARGET', '--timeout', '12000'], token);
      await sleep(400);
      const triggering = await runCli(['pane', 'run', agentTerminal.id, 'echo WAIT_TARGET'], token);
      ensure(triggering.code === 0, 'pane run failed', triggering);
      const wait = await waiting;
      ensure(wait.code === 0 && JSON.parse(wait.out).matched === true, 'pane wait failed', wait);
      const status = await runCli(['pane', 'status', agentTerminal.id, '--state', 'done'], token);
      ensure(status.code === 0 && JSON.parse(status.out).agent.state === 'done', 'pane status failed', status);
      const input = await runCli(['pane', 'input', agentTerminal.id, 'echo TYPED'], token);
      ensure(input.code === 0, 'pane input failed', input);
      const keys = await runCli(['pane', 'keys', agentTerminal.id, 'enter'], token);
      ensure(keys.code === 0, 'pane keys failed', keys);
      const job = await runCli(['pane', 'exec', agentTerminal.id, '--no-wait', '--', 'sleep 0.3'], token);
      const jobId = JSON.parse(job.out).id;
      ensure([0, 3].includes(job.code) && jobId, 'pane exec --no-wait should return a job id', job);
      let polled = null;
      for (let i = 0; i < 20 && !(polled && polled.code === 0); i++) {
        await sleep(250);
        polled = await runCli(['pane', 'job', agentTerminal.id, jobId], token);
      }
      ensure(polled && polled.code === 0 && JSON.parse(polled.out).status === 'completed', 'pane job should report the job completed', polled);
      const observe = await runCli(['pane', 'browser', 'observe', agentBrowser.id, '--elements'], token);
      const observed = JSON.parse(observe.out);
      ensure(observe.code === 0 && Array.isArray(observed.elements) && observed.elements.length > 0, 'observe --elements failed', observe.err);
      const userField = observed.elements.find((element) => element.name === 'User name' && element.tag === 'input');
      const typed = await runCli(['pane', 'browser', 'type', agentBrowser.id, '--ref', userField.ref, '--replace', 'ada'], token);
      ensure(typed.code === 0 && JSON.parse(typed.out).action.control.value === 'ada', 'browser type failed', typed.out);
      const text = await runCli(['pane', 'browser', 'text', agentBrowser.id], token);
      ensure(text.code === 0 && /Sign in/.test(JSON.parse(text.out).text), 'browser text failed', text.err);
      const active = await runCli(['active', '--tab', agentTab.id, '--pane', agentTerminal.id], token);
      ensure(active.code === 0 && JSON.parse(active.out).activeTabId === agentTab.id, 'an agent should bring its own pane forward', active.out);
      await asOwner('POST', '/active', { tabId: personTabId, paneId: termId });
      // An agent may add a pane of its own beside the owner's, and use it.
      const beside = await asAgent('POST', `/tabs/${personTabId}/panes`, { kind: 'terminal' });
      ensure(beside.status === 200 && beside.data.createdBy === 'agent', 'an agent should be able to add its own pane to the owner\'s tab', beside.data);
      const besideExec = await asAgent('POST', `/panes/${beside.data.id}/jobs`, { command: 'echo BESIDE_OK' });
      ensure(besideExec.status === 202 && /BESIDE_OK/.test(besideExec.data.stdout), 'an agent should work in its own pane beside the owner\'s', besideExec.data);
      await asAgent('DELETE', `/panes/${beside.data.id}`);
    });

    await check('on a pane an agent opened, every route answers the agent (including resize and close)', async () => {
      const allowed = [
        ['GET', `/panes/${agentTerminal.id}/text`], ['GET', `/panes/${agentTerminal.id}/read?since=0`],
        ['GET', `/panes/${agentTerminal.id}/wait?match=NO_SUCH_TEXT&timeout=100`],
        ['POST', `/panes/${agentTerminal.id}/input`, { data: '' }], ['POST', `/panes/${agentTerminal.id}/keys`, { keys: ['shift+tab'] }],
        ['POST', `/panes/${agentTerminal.id}/command`, { command: 'echo OWN_PANE', waitMs: 100 }],
        ['POST', `/panes/${agentTerminal.id}/status`, { state: 'unknown' }],
        ['POST', `/panes/${agentTerminal.id}/start`, { cols: 90, rows: 30 }],
        ['POST', `/panes/${agentTerminal.id}/resize`, { cols: 95, rows: 30 }],
        ['GET', `/panes/${agentBrowser.id}/browser/snapshot`], ['GET', `/panes/${agentBrowser.id}/browser/observe?elements=1`],
        ['GET', `/panes/${agentBrowser.id}/browser/elements`], ['GET', `/panes/${agentBrowser.id}/browser/content`],
        ['POST', `/panes/${agentBrowser.id}/browser/wait`, { selector: 'input', timeout: 500 }],
        ['POST', `/panes/${agentBrowser.id}/url`, { url: FIXTURE }],
        ['POST', `/panes/${agentBrowser.id}/browser/action`, { action: 'reload' }],
        ['POST', `/panes/${agentBrowser.id}/browser/sizing`, { mode: 'fit' }],
        ['POST', `/panes/${agentBrowser.id}/resize`, { width: 1100, height: 800 }],
        ['POST', `/tabs/${agentTab.id}/reorder`, { paneId: agentBrowser.id, index: 0 }],
        ['POST', '/active', { tabId: agentTab.id, paneId: agentBrowser.id }]
      ];
      const wrong = [];
      for (const [method, route, body] of allowed) {
        const result = await asAgent(method, route, body);
        if (result.status >= 400) wrong.push(`${method} ${route} -> ${result.status} ${result.data && result.data.code}`);
      }
      ensure(wrong.length === 0, 'these routes should answer an agent on its own pane', wrong);
      const stream = await openStream(asAgent, agentTerminal.id);
      ensure(stream.status === 200, 'an agent should stream its own terminal', stream.status);
      await stream.reader.cancel();
      const ownKey = await client({ 'X-Townmouse-Token': token })('GET', `/panes/${agentTerminal.id}/text`);
      ensure(ownKey.status === 200, 'the plain token should be an agent key', ownKey.status);
    });

    await check('an agent may bring its own pane forward, never one of the owner\'s, and never a tab of only the owner\'s', async () => {
      const ownersTab = (await asOwner('POST', '/tabs', { title: 'Only mine', activate: false })).data;
      await asOwner('POST', `/tabs/${ownersTab.id}/panes`, { kind: 'terminal' });
      // Put the person back on their own pane, where an earlier check left its own tab forward.
      await asOwner('POST', '/active', { tabId: personTabId, paneId: termId });
      const before = (await asOwner('GET', '/state')).data;
      ensure(before.activeTabId === personTabId && before.activePaneId === termId, 'the person should start on their own pane', { tab: before.activeTabId, pane: before.activePaneId });
      const own = (await asAgent('POST', `/tabs/${personTabId}/panes`, { kind: 'terminal' })).data;
      const ownersPane = await asAgent('POST', '/active', { tabId: personTabId, paneId: termId });
      ensure(ownersPane.status === 403 && ownersPane.data.code === 'OWNER_ONLY', 'an agent must not bring the owner\'s pane forward', ownersPane.data);
      const switchTo = await asAgent('POST', '/active', { tabId: ownersTab.id });
      ensure(switchTo.status === 403 && switchTo.data.code === 'OWNER_ONLY', 'an agent must not switch the person to a tab of only the owner\'s panes', switchTo.data);
      const moved = await asAgent('POST', `/tabs/${ownersTab.id}/reorder`, { paneId: termId, index: 0 });
      ensure(moved.status === 403 || moved.status === 404, 'an agent must not rearrange the owner\'s tab', moved);
      const unmoved = (await asOwner('GET', '/state')).data;
      ensure(unmoved.activeTabId === personTabId && unmoved.activePaneId === termId, 'a refusal must not move the person', { tab: unmoved.activeTabId, pane: unmoved.activePaneId });
      const ownForward = await asAgent('POST', '/active', { tabId: personTabId, paneId: own.id });
      ensure(ownForward.status === 200 && ownForward.data.activePaneId === own.id, 'an agent should bring its own pane forward', ownForward.data && ownForward.data.error);
      const closedOwn = await asAgent('DELETE', `/panes/${own.id}`);
      ensure(closedOwn.status === 200 && closedOwn.data.state.activePaneId === termId, 'closing the pane it brought forward should give the person their pane back', closedOwn.data.state && closedOwn.data.state.activePaneId);
      await asOwner('DELETE', `/tabs/${ownersTab.id}`);
    });

    await check('an agent closes its own panes and a tab of its own; the owner uses an agent pane freely', async () => {
      const closedPane = await asAgent('DELETE', `/panes/${agentBrowser.id}`);
      ensure(closedPane.status === 200 && !paneIn(closedPane.data.state, agentBrowser.id), 'an agent should close its own pane', closedPane.data && closedPane.data.error);
      const closedTab = await asAgent('DELETE', `/tabs/${agentTab.id}`);
      ensure(closedTab.status === 200, 'an agent should close a tab of its own', closedTab.data && closedTab.data.error);
      const seeded = owner.boot.state.tabs[0].panes[0];
      const ownerReads = await asOwner('GET', `/panes/${seeded.id}/text`);
      ensure(ownerReads.status === 200, 'the owner should read an agent pane', ownerReads.status);
      const ownerGrant = await asOwner('POST', `/panes/${seeded.id}/permission`, { permission: 'private' });
      ensure(ownerGrant.status === 409 && ownerGrant.data.code === 'AGENT_PANE', 'an agent pane has no grant to change', ownerGrant.data);
      const agentAsksOwn = await asAgent('POST', `/panes/${seeded.id}/request-access`, { level: 'view' });
      ensure(agentAsksOwn.status === 409 && agentAsksOwn.data.code === 'AGENT_PANE', 'there is nothing to ask on an agent pane', agentAsksOwn.data);
    });

    // ── 8. No password value ever leaves in a result ─────────────────────────
    // The audit is the helper's, so this and the password-results test read the
    // same routes. Here it runs on a pane the owner granted, and on one of the
    // agent's own.

    await check('passwords: nothing an agent reads or does on a pane it was given carries a password value, and typing still fills the field', async () => {
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'control' });
      const count = await passwordAudit(asAgent, browserId, 'granted pane');
      ensure(count >= 11, 'the audit should have covered every read and action', count);
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'view' });
      const view = await asAgent('GET', `/panes/${browserId}/browser/elements`);
      ensure(view.status === 200 && !view.text.includes('at-'), 'at View only the catalog should be readable and hold no password', view.status);
      await asOwner('POST', `/panes/${browserId}/permission`, { permission: 'private' });
    });

    await check('passwords: the same holds on a pane the agent opened itself', async () => {
      const own = await asAgent('POST', `/tabs/${personTabId}/panes`, { kind: 'browser', url: FIXTURE });
      ensure(own.status === 200, 'the agent could not open its own browser pane', own.data);
      await passwordAudit(asAgent, own.data.id, 'agent pane');
      await asAgent('DELETE', `/panes/${own.data.id}`);
    });

    // ── 9. Across a restart ─────────────────────────────────────────────────
    const agentKept = (await asAgent('POST', '/tabs', { title: 'Agent kept' })).data;
    await asAgent('POST', `/tabs/${agentKept.id}/panes`, { kind: 'terminal' });
    await asOwner('POST', `/panes/${termId}/permission`, { permission: 'control' });
    await sleep(700);

    await check('the saved workspace records whose pane is whose', async () => {
      const saved = JSON.parse(fs.readFileSync(path.join(home, 'workspace.json'), 'utf8'));
      ensure(saved.version === 2, 'the saved workspace should be version 2', saved.version);
      // Pane ids are not saved, so the panes are found by the titles set for them.
      const mine = saved.tabs.flatMap((t) => t.panes).find((pane) => pane.title === 'My shell');
      const orchestrator = saved.tabs.flatMap((t) => t.panes).find((pane) => pane.title === 'Orchestrator');
      ensure(mine && mine.createdBy === 'human', 'the owner\'s pane should be saved as the owner\'s', mine);
      ensure(orchestrator && orchestrator.createdBy === 'agent', 'the Orchestrator should be saved as the agents\'', orchestrator);
      ensure(!('grant' in mine) && !('agentAccess' in mine), 'a grant is not saved: it is given to a pane that will not exist', Object.keys(mine));
    });

    await stop(app);
    appLog = '';
    app = startApp(home);
    await waitHealth();
    const second = await ownerSession();
    const asOwner2 = client(second.headers);
    const asAgent2 = client({ 'X-Townmouse-Token': second.token });

    await check('after a restart an agent\'s pane is still the agent\'s, and one of the owner\'s comes back Private', async () => {
      ensure(second.token === token, 'the workspace token should survive a restart');
      const stale = await client(owner.headers)('GET', '/state');
      ensure(stale.status === 403 && stale.data.code === 'UNKNOWN_KEY', 'the page key from before the restart must stop working, with the code the page waits for', stale);
      const state = (await asOwner2('GET', '/state')).data;
      ensure(state.restored === true, 'the workspace should be restored', state);
      const mine = state.tabs.flatMap((t) => t.panes).find((pane) => pane.title === 'My shell');
      ensure(mine && mine.createdBy === 'human' && mine.agentAccess.level === 'private', 'the owner\'s pane should come back Private', mine && { createdBy: mine.createdBy, agentAccess: mine.agentAccess });
      const keptByTitle = state.tabs.flatMap((t) => t.panes).filter((pane) => pane.title === 'Orchestrator');
      ensure(keptByTitle.length >= 1 && keptByTitle.every((pane) => pane.createdBy === 'agent'), 'the Orchestrator should come back as the agents\'', keptByTitle);
      const refused = await asAgent2('GET', `/panes/${mine.id}/text`);
      ensure(refused.status === 403 && refused.data.code === 'PANE_PRIVATE', 'an agent should be refused on the owner\'s pane after a restart', refused.data);
      const agentTabAfter = state.tabs.find((t) => t.title === 'Agent kept');
      ensure(agentTabAfter && agentTabAfter.panes.length === 1, 'the agent\'s tab should be restored', state.tabs.map((t) => t.title));
      const works = await asAgent2('POST', `/panes/${agentTabAfter.panes[0].id}/jobs`, { command: 'echo AFTER_RESTART' });
      ensure(works.status === 202 && /AFTER_RESTART/.test(works.data.stdout), 'an agent should work in its own pane after a restart', works.data);
      const orchestrator = keptByTitle[0];
      const exec = await asAgent2('POST', `/panes/${orchestrator.id}/jobs`, { command: 'echo ORCHESTRATOR_AFTER_RESTART' });
      ensure(exec.status === 202 && /ORCHESTRATOR_AFTER_RESTART/.test(exec.data.stdout), 'the Orchestrator pane should work for an agent after a restart', exec.data);
    });
    await stop(app);
    app = null;

    // An older saved workspace could not tell the seeded Orchestrator from the
    // owner's panes, because nothing told them apart.
    const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-pane-access-legacy-'));
    fs.writeFileSync(path.join(legacyHome, 'workspace.json'), JSON.stringify({
      version: 1,
      savedAt: new Date().toISOString(),
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [{
        title: 'Workspace 1', createdBy: 'human',
        panes: [
          { kind: 'terminal', title: 'Orchestrator', createdBy: 'human', cwd: legacyHome, cols: 100, rows: 30 },
          { kind: 'browser', title: 'Person page', createdBy: 'human', url: FIXTURE }
        ]
      }]
    }));
    app = startApp(legacyHome);
    await waitHealth();
    const legacy = await ownerSession();
    const asLegacyAgent = client({ 'X-Townmouse-Token': legacy.token });

    await check('an older workspace gets its Orchestrator back as the agents\' pane, and its other panes as the owner\'s', async () => {
      const state = (await client(legacy.headers)('GET', '/state')).data;
      const panes = state.tabs[0].panes;
      const orchestrator = panes.find((pane) => pane.title === 'Orchestrator');
      const page = panes.find((pane) => pane.title === 'Person page');
      ensure(orchestrator && orchestrator.createdBy === 'agent', 'the legacy Orchestrator should be an agent pane', orchestrator && orchestrator.createdBy);
      ensure(page && page.createdBy === 'human' && page.agentAccess.level === 'private', 'the legacy owner pane should be Private', page && page.agentAccess);
      const exec = await asLegacyAgent('POST', `/panes/${orchestrator.id}/jobs`, { command: 'echo LEGACY_ORCHESTRATOR_OK' });
      ensure(exec.status === 202 && /LEGACY_ORCHESTRATOR_OK/.test(exec.data.stdout), 'an agent should work in the legacy Orchestrator pane', exec.data);
      const refused = await asLegacyAgent('GET', `/panes/${page.id}/browser/content`);
      ensure(refused.status === 403 && refused.data.code === 'PANE_PRIVATE', 'the legacy owner pane should be Private', refused.data);
      const saved = JSON.parse(fs.readFileSync(path.join(legacyHome, 'workspace.json'), 'utf8'));
      ensure(saved.version === 2, 'the workspace should be saved again in the current form', saved.version);
    });
    await stop(app);
    app = null;
    fs.rmSync(legacyHome, { recursive: true, force: true });
  } catch (error) {
    results.push({ name: 'setup', ok: false });
    console.log(`FAIL setup\n  ${error.message}\n${appLog.slice(-1200)}`);
  } finally {
    await stop(app);
    fixture.close();
    fs.rmSync(home, { recursive: true, force: true });
  }

  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  for (const result of results.filter((entry) => !entry.ok)) console.log(`FAILED: ${result.name}`);
  console.log(`RESULT passed=${passed} total=${results.length} failures=${failed}`);
  if (failed) process.exitCode = 1;
})();
