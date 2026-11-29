'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const pty = require('node-pty');
const { resolveShell } = require('./shell-resolve');
const { replayTranscript } = require('./replay-text');
const { buildGuide } = require('./agent-guide');
const { createPatternMatcher } = require('./safe-regex');

const MAX_PANES_PER_TAB = 4;
const MAX_TABS = 24;
const MAX_TERMINAL_PANES = 24;
const MAX_BUFFER = 200_000;
// HTTP/1.1 browsers allow six connections per origin. Keep two slots free for
// input/state/close so terminal streams cannot starve the controls. Panes over
// this cap fall back to the polling API instead of holding a socket open.
const MAX_ACTIVE_STREAMS = 4;

// Tracked, non-interactive jobs. Bounded so a long session cannot accumulate
// output forever. Interactive programs still belong in the PTY.
const MAX_JOBS_PER_PANE = 40;
const MAX_JOB_OUTPUT = 512 * 1024;

// Variables a parent AI harness exports about *its own* process. A pane is an
// independent session, not a child of whatever launched the TownMouse server,
// so inheriting these makes a fresh harness believe it is a nested child
// (which, among other things, disables conversation saving). Credentials and
// configuration are deliberately kept.
const INHERITED_SESSION_ENV = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_AUTO_MODE_SERVER',
  'CLAUDE_PID',
  'CLAUDE_EFFORT'
]);

function paneEnvironment(extra = {}) {
  const env = {};
  const strip = new Set(INHERITED_SESSION_ENV);
  for (const name of String(process.env.TOWNMOUSE_PANE_ENV_STRIP || '').split(',')) {
    const trimmed = name.trim();
    if (trimmed) strip.add(trimmed);
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (strip.has(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function installWorkspacePanes(app, browserWorkspace, options = {}) {
  const port = options.port || Number(process.env.PORT) || 11357;
  const apiUrl = `http://127.0.0.1:${port}/api/panes`;
  const cliPath = path.join(__dirname, '..', 'scripts', 'panes');
  const epoch = crypto.randomUUID();
  const tokenDir = path.join(os.homedir(), '.townmouse');
  const tokenFile = path.join(tokenDir, 'pane-token');
  let token = '';
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (_) { /* first run */ }
  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  }
  try { fs.chmodSync(tokenFile, 0o600); } catch (_) { /* best effort */ }
  // Attachment uploads are owner-gated at the page boundary, but a terminal
  // agent inside the workspace presents this scoped pane token instead.
  app.locals.townmousePaneToken = token;

  // Two keys, two callers. The workspace token is the agents' key: one per
  // machine, kept on disk, handed to every terminal pane and to the CLI. The
  // page key is the owner's: minted per server run, never written anywhere,
  // and handed once, by the cookie-proven bootstrap route, to the person's
  // page. Who is asking is read from the key a request presents, never from a
  // field in its body, so an agent that sends createdBy: "human" stays an agent.
  const pageKey = crypto.randomBytes(32).toString('hex');
  // What an agent has on a pane, lowest first. The words are the terminal
  // surface's: Private, View only, Allow control.
  const ACCESS = { private: 0, view: 1, control: 2 };
  const ACCESS_LABEL = { private: 'Private', view: 'View only', control: 'Allow control' };
  // An unanswered ask clears itself, and one the owner declined may not be
  // repeated at once, so a person who was away does not find a pile of prompts.
  const ACCESS_REQUEST_TTL_MS = 5 * 60 * 1000;
  const ACCESS_DECLINE_TTL_MS = 5 * 60 * 1000;

  const stateDir = process.env.TOWNMOUSE_STATE_DIR || path.join(os.homedir(), '.townmouse');
  const stateFile = path.join(stateDir, 'workspace.json');

  const tabs = new Map();
  const panes = new Map();
  let activeTabId = null;
  let activePaneId = null;
  let restored = false;
  let savedWorkspace = false;
  let olderWorkspace = false;
  let restorePromise = null;
  let saveTimer = null;
  let shuttingDown = false;
  let activeStreams = 0;
  // Each state answer is numbered as it is built. A page that has a newer
  // answer ignores an older one still on the wire, so what the person just
  // changed cannot flash back for a moment.
  let stateSeq = 0;

  const id = (prefix) => prefix + '_' + crypto.randomBytes(6).toString('hex');
  const route = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await fn(req, res); }
    catch (error) {
      // Some refusals (a stale target) carry a structured body so the caller can
      // tell "rejected, look again" apart from an ordinary error.
      res.status(error.status || 400).json(error.body || { error: error.message });
    }
  };
  app.use('/api/panes', (req, res, next) => {
    if (req.body == null) req.body = {};
    next();
  });
  // Length is compared first so a wrong-length guess cannot throw inside the
  // constant-time comparison; both keys are fixed-length hex.
  const sameSecret = (supplied, secret) => {
    if (typeof supplied !== 'string') return false;
    const given = Buffer.from(supplied);
    const held = Buffer.from(secret);
    return given.length === held.length && crypto.timingSafeEqual(given, held);
  };
  // 'owner' is the person's page. 'agent' is anything holding the workspace token.
  const callerOf = (req) => {
    if (sameSecret(req.get('X-Townmouse-Owner'), pageKey)) return 'owner';
    const supplied = req.get('X-Townmouse-Token') || (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    return sameSecret(supplied, token) ? 'agent' : null;
  };
  const auth = (req, res, next) => {
    const caller = callerOf(req);
    // The code lets the page tell a stale key (the server restarted) from any
    // other refusal, and renew its session without bothering the person.
    if (!caller) { res.status(403).json({ error: 'Workspace token required.', code: 'UNKNOWN_KEY' }); return; }
    req.caller = caller;
    next();
  };
  const tabOf = (pane) => tabs.get(pane.tabId) || null;

  // ── Who may do what on a pane ─────────────────────────────────────────────
  //
  // A pane belongs to whoever asked for it: the owner's page, or an agent
  // through the CLI or the API. The owner may do anything. An agent has
  // control of a pane an agent opened, and exactly the grant the owner has
  // given on one of the owner's own panes: nothing (Private), reading (View
  // only), or reading and driving (Allow control). Everything below is
  // enforced here, in the routes, so hiding a control in a page changes
  // nothing about what a request can do.

  function refuse(status, code, message, extra = {}) {
    throw Object.assign(new Error(message), { status, body: { error: message, code, ...extra } });
  }

  // What an agent currently has on a pane. The same object is put on every
  // pane in every state response, so the page and the CLI cannot disagree
  // with the routes.
  function agentAccess(pane) {
    const level = pane.createdBy === 'agent' ? 'control' : pane.grant;
    return { level, label: ACCESS_LABEL[level] };
  }

  function hasAccess(pane, caller, need) {
    if (!pane) return false;
    if (caller === 'owner') return true;
    return ACCESS[agentAccess(pane).level] >= ACCESS[need];
  }

  // A refusal names the pane's level and the one command that asks the owner
  // for more, so an agent's next step is never a guess.
  function requireAccess(pane, caller, need) {
    if (hasAccess(pane, caller, need)) return;
    const access = agentAccess(pane);
    const ask = `panes pane request ${pane.id} --level ${need}`;
    if (access.level === 'private') {
      refuse(403, 'PANE_PRIVATE',
        `This pane is Private: the owner has not given an agent access. Ask for it: ${ask}`, { paneId: pane.id, agentAccess: access });
    }
    refuse(403, 'PANE_VIEW_ONLY',
      `The owner gave an agent View only on this pane. Ask for control: ${ask}`, { paneId: pane.id, agentAccess: access });
  }

  // Some things are the owner's alone on the owner's own panes, whatever an
  // agent has been given: ending the pane, resizing it, and changing the grant.
  function requireOwner(pane, caller, verb) {
    if (caller === 'owner' || pane.createdBy === 'agent') return;
    refuse(403, 'OWNER_ONLY', `Only the owner can ${verb} one of the owner's panes.`, { paneId: pane.id, agentAccess: agentAccess(pane) });
  }

  function paneOr404(paneId) {
    const pane = panes.get(paneId);
    if (!pane) refuse(404, 'PANE_NOT_FOUND', 'Pane not found.');
    return pane;
  }

  function tabOr404(tabId) {
    const tab = tabs.get(tabId);
    if (!tab) refuse(404, 'TAB_NOT_FOUND', 'Workspace tab not found.');
    return tab;
  }

  // A pending ask, or null once it has waited long enough for an answer.
  function currentRequest(pane) {
    const request = pane.accessRequest;
    if (!request) return null;
    if (Date.now() - request.at > ACCESS_REQUEST_TTL_MS) {
      pane.accessRequest = null;
      return null;
    }
    return {
      level: request.level,
      label: ACCESS_LABEL[request.level],
      message: request.message,
      at: request.at,
      expiresAt: request.at + ACCESS_REQUEST_TTL_MS
    };
  }

  // "Not now" means the owner does not want to be asked about this pane for a
  // while, whatever the level: a smaller or a larger ask both wait.
  function recentlyDeclined(pane) {
    const declined = pane.accessDeclined;
    return Boolean(declined && Date.now() - declined.at <= ACCESS_DECLINE_TTL_MS);
  }

  // Changing the grant ends what an agent already holds on the pane, the way
  // the terminal surface rotates a connection token: an output stream an agent
  // is reading closes, and the long routes (waits, a queued action, a job that
  // is being waited on) look again before they answer.
  function setGrant(pane, level) {
    const wasControl = ACCESS[agentAccess(pane).level];
    pane.grant = level;
    pane.accessRequest = null;
    if (pane.kind === 'browser' && pane.browserId) browserWorkspace.grant(pane.browserId, level);
    if (ACCESS[level] < wasControl) {
      for (const stream of [...pane.streams]) if (stream.paneViewer === 'agent') stream.endPaneStream?.();
    }
  }

  function createTab(title, createdBy = 'human') {
    if (tabs.size >= MAX_TABS) {
      throw Object.assign(new Error('Close a workspace tab before opening another.'), { status: 409 });
    }
    const tab = { id: id('t'), title: title || `Workspace ${tabs.size + 1}`, createdBy, panes: [] };
    tabs.set(tab.id, tab);
    if (!activeTabId) activeTabId = tab.id;
    scheduleSave();
    return tab;
  }

  const clampCols = (value) => Math.max(20, Math.min(400, Math.round(Number(value) || 100)));
  const clampRows = (value) => Math.max(5, Math.min(200, Math.round(Number(value) || 30)));
  const KEY_SEQUENCES = {
    enter: '\r', return: '\r', esc: '\x1b', escape: '\x1b', tab: '\t',
    backspace: '\x7f', delete: '\x1b[3~', space: ' ',
    up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
    home: '\x1b[H', end: '\x1b[F', pgup: '\x1b[5~', pgdn: '\x1b[6~',
    pageup: '\x1b[5~', pagedown: '\x1b[6~'
  };

  function keySequence(name) {
    const raw = String(name || '').trim();
    if (!raw || raw.length > 40) throw Object.assign(new Error('Invalid key name.'), { status: 400 });
    const parts = raw.toLowerCase().split('+').filter(Boolean);
    const key = parts.pop();
    let sequence = KEY_SEQUENCES[key];
    if (!sequence && key.length === 1) sequence = key;
    if (!sequence) throw Object.assign(new Error(`Unknown key: ${raw}`), { status: 400 });
    const ctrl = parts.includes('ctrl') || parts.includes('control');
    const alt = parts.includes('alt') || parts.includes('option');
    const shift = parts.includes('shift');
    if (key === 'tab' && shift) sequence = '\x1b[Z';
    else if (ctrl && key.length === 1) sequence = String.fromCharCode(key.charCodeAt(0) & 0x1f);
    if (alt) sequence = '\x1b' + sequence;
    return sequence;
  }

  // A terminal can outrun a slow SSE reader. Honor write backpressure instead
  // of letting Node queue every chunk in memory. Once a reader falls behind we
  // end its stream; the client's polling fallback catches up from /read.
  function sendStreamEvent(stream, event) {
    if (stream._sseBlocked) {
      stream._sseDropped = true;
      return;
    }
    try {
      if (!stream.write(event)) {
        stream._sseBlocked = true;
        stream.once('drain', () => {
          stream._sseBlocked = false;
          if (stream._sseDropped) {
            try { stream.end(); } catch (_) { /* already gone */ }
          }
        });
      }
    } catch (_) {
      stream._sseDropped = true;
      try { stream.end(); } catch (_) { /* already gone */ }
    }
  }

  function startPanePty(pane) {
    const env = paneEnvironment({
      TERM: 'xterm-256color',
      TOWNMOUSE_API: apiUrl,
      TOWNMOUSE_TOKEN: token,
      TOWNMOUSE_TAB_ID: pane.tabId,
      TOWNMOUSE_PANE_ID: pane.id,
      TOWNMOUSE_PANES_CLI: cliPath
    });
    pane.cwd = pane.cwd || os.homedir();
    const shell = resolveShell();
    // A fresh program is not the previous task. Drop the old agent-reported
    // "done"/"working" label rather than presenting it as a report about this
    // program.
    pane.agentState = null;
    pane.agentMessage = '';
    pane.agentStateAt = null;
    pane.exited = false;
    pane.exitCode = null;
    pane.exitSignal = null;
    pane.startedAt = Date.now();
    // The widest the shell has been. What it printed was laid out for that many
    // columns, and a viewer that is narrower must be told, so it can show the
    // output at that width first (see the terminal mounting in public/panes.mjs).
    pane.maxCols = Math.max(pane.maxCols || 0, pane.cols);
    const child = pty.spawn(shell, ['-l'], {
      name: 'xterm-256color', cols: pane.cols, rows: pane.rows,
      cwd: pane.cwd, env
    });
    pane.pty = child;
    child.onData((data) => {
      pane.lastOutputAt = Date.now();
      pane.buffer += data;
      pane.totalOffset += data.length;
      if (pane.buffer.length > MAX_BUFFER) pane.buffer = pane.buffer.slice(-MAX_BUFFER);
      pane.bufferStart = pane.totalOffset - pane.buffer.length;
      const event = `data: ${JSON.stringify({ data, offset: pane.totalOffset })}\n\n`;
      for (const stream of pane.streams) sendStreamEvent(stream, event);
    });
    child.onExit((event = {}) => {
      // Program status only. Whether the *agent* finished is its own report,
      // and a quiet or exited program is not that report.
      pane.exited = true;
      pane.exitCode = Number.isFinite(Number(event.exitCode)) ? Number(event.exitCode) : null;
      pane.exitSignal = event.signal ?? null;
      pane.exitedAt = Date.now();
      pane.lastOutputAt = Date.now();
    });
  }

  async function createPane(tabId, kind, opts = {}) {
    let tab = tabs.get(tabId);
    if (!tab) throw Object.assign(new Error('Workspace tab not found.'), { status: 404 });
    if (tab.panes.length >= MAX_PANES_PER_TAB) {
      throw Object.assign(new Error('A workspace tab holds at most four panes.'), { status: 409 });
    }
    if (kind !== 'browser' && [...panes.values()].filter((pane) => pane.kind === 'terminal').length >= MAX_TERMINAL_PANES) {
      throw Object.assign(new Error('Close a terminal pane before opening another.'), { status: 409 });
    }
    // createdBy is decided by the caller of this function from who asked, and
    // is never taken from a request body: the routes pass the key's owner.
    const pane = {
      id: id('p'), tabId, kind: kind === 'browser' ? 'browser' : 'terminal',
      title: opts.title || '', titleLocked: Boolean(opts.title), url: '', browserId: null, pty: null,
      createdBy: opts.createdBy === 'agent' ? 'agent' : 'human',
      // The owner's panes start Private. A grant lives in memory only: after a
      // restart the panes come back empty, so an agent asks again rather than
      // inheriting access given to something that no longer exists.
      grant: 'private', accessRequest: null, accessDeclined: null,
      cwd: opts.cwd || null,
      buffer: '', bufferStart: 0, totalOffset: 0, streams: new Set(),
      cols: clampCols(opts.cols), rows: clampRows(opts.rows), maxCols: 0, exited: false,
      exitCode: null, exitSignal: null, lastOutputAt: Date.now(), createdAt: Date.now(),
      startedAt: null, exitedAt: null, jobs: [], liveJobs: 0,
      agentState: null, agentMessage: '', agentStateAt: null
    };
    if (pane.kind === 'browser') {
      // The page session records the same truth: an agent's pane is an agent
      // context; one of the owner's panes is the owner's, and takes the grant.
      const browser = await browserWorkspace.create(pane.createdBy === 'agent' ? 'agent' : 'human', opts.url);
      tab = tabs.get(tabId);
      if (!tab) {
        await browserWorkspace.close(browser.id).catch(() => {});
        throw Object.assign(new Error('Workspace tab was closed while the browser opened.'), { status: 404 });
      }
      if (tab.panes.length >= MAX_PANES_PER_TAB) {
        await browserWorkspace.close(browser.id).catch(() => {});
        throw Object.assign(new Error('A workspace tab holds at most four panes.'), { status: 409 });
      }
      pane.browserId = browser.id;
      pane.url = browser.url && browser.url !== 'about:blank' ? browser.url : (opts.url || '');
      pane.title = opts.title || browser.title || 'Browser';
    } else {
      pane.title = opts.title || `Terminal ${tab.panes.length + 1}`;
      pane.cwd = opts.cwd || os.homedir();
      // UI-created panes defer the PTY until the client has measured the pane,
      // so the first prompt wraps at the width the user can actually see.
      if (opts.start !== false) startPanePty(pane);
    }
    tab.panes.push(pane);
    panes.set(pane.id, pane);
    scheduleSave();
    return pane;
  }

  function scheduleSave() {
    if (!restored || shuttingDown) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveState().catch(() => { /* the next mutation retries */ });
    }, 150).unref?.();
  }

  async function saveState() {
    const list = [...tabs.values()];
    const activeIndex = Math.max(0, list.findIndex((tab) => tab.id === activeTabId));
    const activeTab = list[activeIndex];
    const activePaneIndex = activeTab
      ? Math.max(0, activeTab.panes.findIndex((pane) => pane.id === activePaneId))
      : 0;
    const payload = {
      // Version 2 is the first that can be trusted for ownership: it records
      // who asked for each pane, as the server decided it.
      version: 2,
      savedAt: new Date().toISOString(),
      activeTabIndex: activeIndex,
      activePaneIndex,
      tabs: list.map((tab) => ({
        title: tab.title,
        createdBy: tab.createdBy,
        panes: tab.panes.map((pane) => ({
          kind: pane.kind,
          title: pane.titleLocked ? pane.title : undefined,
          url: pane.kind === 'browser' ? pane.url : undefined,
          cwd: pane.kind === 'terminal' ? pane.cwd : undefined,
          cols: pane.kind === 'terminal' ? pane.cols : undefined,
          rows: pane.kind === 'terminal' ? pane.rows : undefined,
          createdBy: pane.createdBy
        }))
      }))
    };
    await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
    const temp = stateFile + '.tmp';
    await fs.promises.writeFile(temp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    await fs.promises.rename(temp, stateFile);
  }

  async function restoreState() {
    let saved;
    try { saved = JSON.parse(await fs.promises.readFile(stateFile, 'utf8')); }
    catch (_) { return; }
    if (!saved || !Array.isArray(saved.tabs)) return;
    savedWorkspace = true;
    // Written before ownership could be trusted; it is saved again in the
    // current form once it has been read, so the migration happens once.
    olderWorkspace = Number(saved.version || 1) < 2;
    for (const savedTab of saved.tabs.slice(0, MAX_TABS)) {
      const tab = createTab(
        typeof savedTab.title === 'string' ? savedTab.title : 'Workspace',
        savedTab.createdBy === 'agent' ? 'agent' : 'human'
      );
      for (const savedPane of (savedTab.panes || []).slice(0, MAX_PANES_PER_TAB)) {
        try {
          // A browser pane that was never navigated saves about:blank, which
          // the address validator correctly rejects. Omitting it creates a
          // fresh blank browser pane instead of silently dropping the pane.
          const savedUrl = typeof savedPane.url === 'string' && savedPane.url !== 'about:blank'
            ? savedPane.url
            : undefined;
          // Whose pane it is comes back with it. An agent's pane stays the
          // agents' to use after a restart; one of the owner's comes back
          // Private, because its grant was given to a pane that no longer
          // exists. Before version 2 the seeded Orchestrator pane was recorded
          // as the owner's, since nothing told the two apart: it is the place
          // the agents work in, so an older workspace gets it back as theirs.
          const legacyOrchestrator = Number(saved.version || 1) < 2 &&
            savedPane.title === 'Orchestrator' && savedPane.kind !== 'browser' &&
            savedPane.createdBy !== 'agent';
          await createPane(tab.id, savedPane.kind === 'browser' ? 'browser' : 'terminal', {
            title: typeof savedPane.title === 'string' ? savedPane.title : undefined,
            url: savedUrl,
            cwd: typeof savedPane.cwd === 'string' ? savedPane.cwd : undefined,
            cols: savedPane.cols,
            rows: savedPane.rows,
            createdBy: legacyOrchestrator || savedPane.createdBy === 'agent' ? 'agent' : 'human'
          });
        } catch (_) { /* one bad pane must not lose the rest of the workspace */ }
      }
    }
    const list = [...tabs.values()];
    if (!list.length) return;
    const active = list[Math.min(Math.max(0, Number(saved.activeTabIndex) || 0), list.length - 1)];
    if (!active) return;
    activeTabId = active.id;
    const pane = active.panes[Math.min(Math.max(0, Number(saved.activePaneIndex) || 0), Math.max(0, active.panes.length - 1))];
    activePaneId = pane ? pane.id : (active.panes[0]?.id || null);
  }

  // A pane as a caller may see it. The owner sees everything. An agent is
  // shown the shape of a Private pane, and nothing in it: no title, address,
  // working directory or status, only what an agent has and whether an ask of
  // its own is waiting. So the agent can count the panes and ask about one,
  // and cannot learn what the person is doing there.
  function serializePane(pane, viewer = 'owner') {
    const access = agentAccess(pane);
    const request = currentRequest(pane);
    if (viewer === 'agent' && pane.createdBy === 'human' && access.level === 'private') {
      return {
        id: pane.id, tabId: pane.tabId, kind: pane.kind, createdBy: 'human',
        agentAccess: access, accessRequest: request, redacted: true
      };
    }
    if (pane.kind === 'browser' && pane.browserId) {
      const browser = browserWorkspace.get(pane.browserId);
      if (browser) {
        const liveUrl = browser.page.url();
        if (liveUrl && liveUrl !== 'about:blank') pane.url = liveUrl;
        if (!pane.titleLocked) pane.title = browser.title || pane.title;
        pane.sizing = browser.sizing;
      } else {
        pane.url = '';
        if (!pane.titleLocked) pane.title = 'Browser unavailable';
      }
    }
    const programStatus = pane.exited ? 'exited' : (pane.kind === 'terminal' && !pane.pty ? 'starting' : 'running');
    const latestJob = pane.jobs.length ? serializeJob(pane.jobs[pane.jobs.length - 1], false) : null;
    return {
      id: pane.id, tabId: pane.tabId, kind: pane.kind, title: pane.title,
      url: pane.url, browserId: pane.browserId,
      sizing: pane.kind === 'browser' ? pane.sizing : undefined,
      cwd: pane.kind === 'terminal' ? pane.cwd : undefined,
      cols: pane.cols, rows: pane.rows,
      // The widest the shell has been; its output was laid out for at most this.
      maxCols: pane.kind === 'terminal' ? Math.max(pane.maxCols || 0, pane.cols) : undefined,
      // Kept flat for existing callers; the three meanings are also exposed
      // separately below so they cannot be confused with one another.
      status: programStatus,
      programStatus,
      program: {
        status: programStatus,
        startedAt: pane.startedAt,
        exitedAt: pane.exitedAt,
        exitCode: pane.exitCode,
        exitSignal: pane.exitSignal
      },
      lastOutputAt: pane.lastOutputAt,
      idleMs: Math.max(0, Date.now() - pane.lastOutputAt),
      exitCode: pane.exitCode,
      exitSignal: pane.exitSignal,
      // Agent-reported status: what the AI last said about its own work.
      agentState: pane.agentState,
      agentMessage: pane.agentMessage,
      agentStateAt: pane.agentStateAt,
      agentStateAgeMs: pane.agentStateAt ? Math.max(0, Date.now() - pane.agentStateAt) : null,
      agent: {
        state: pane.agentState,
        message: pane.agentMessage,
        reportedAt: pane.agentStateAt,
        ageMs: pane.agentStateAt ? Math.max(0, Date.now() - pane.agentStateAt) : null
      },
      // Command status: the most recent tracked job, if any.
      command: latestJob ? {
        jobId: latestJob.id,
        status: latestJob.status,
        exitCode: latestJob.exitCode,
        startedAt: latestJob.startedAt,
        endedAt: latestJob.endedAt
      } : null,
      // createdBy says whose pane it is; agentAccess says what an agent has on
      // it now; accessRequest is an agent's unanswered ask.
      createdBy: pane.createdBy,
      agentAccess: access,
      accessRequest: request,
      active: pane.id === activePaneId
    };
  }

  function serializeJob(job, includeOutput = true) {
    const payload = {
      id: job.id,
      paneId: job.paneId,
      command: job.command,
      status: job.status,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      elapsedMs: (job.endedAt || Date.now()) - job.startedAt,
      exitCode: job.exitCode,
      signal: job.signal,
      timedOut: job.timedOut
    };
    if (includeOutput) {
      payload.stdout = job.stdout;
      payload.stderr = job.stderr;
      payload.stdoutTruncated = job.stdoutTruncated;
      payload.stderrTruncated = job.stderrTruncated;
    }
    return payload;
  }
  function serializeTab(tab, viewer = 'owner') {
    return { id: tab.id, title: tab.title, createdBy: tab.createdBy || 'human', active: tab.id === activeTabId, panes: tab.panes.map((pane) => serializePane(pane, viewer)) };
  }
  // viewer tells the caller how the server sees it, so a page whose key has
  // gone stale (the server restarted) knows to renew it instead of quietly
  // drawing an agent's view of the person's own panes.
  function state(viewer = 'owner') {
    return {
      host: os.hostname().replace(/\.local$/i, '').toLowerCase(),
      epoch,
      seq: ++stateSeq,
      restored,
      viewer,
      tabs: [...tabs.values()].map((tab) => serializeTab(tab, viewer)),
      activeTabId, activePaneId,
      limits: { maxTabs: MAX_TABS, maxPanesPerTab: MAX_PANES_PER_TAB, maxTerminalPanes: MAX_TERMINAL_PANES }
    };
  }
  function ensureInitial() {
    if (!restorePromise) {
      // Seed exactly once. An intentionally empty workspace (the user closed
      // the last tab) must stay empty across state polls.
      restorePromise = restoreState()
        .catch(() => { /* corrupt state is not fatal */ })
        .then(async () => {
          restored = true;
          if (olderWorkspace) {
            olderWorkspace = false;
            await saveState().catch(() => { /* the next change retries */ });
          }
          if (savedWorkspace || tabs.size) return;
          const tab = createTab('Workspace 1');
          // The Orchestrator pane is the place an agent works in: the person
          // starts one there, and it reports and runs from inside it. It is
          // the agents' pane from the first moment; what the person adds is
          // theirs.
          const pane = await createPane(tab.id, 'terminal', { title: 'Orchestrator', createdBy: 'agent' });
          activeTabId = tab.id;
          activePaneId = pane.id;
        });
    }
    return restorePromise;
  }
  function killPty(pane) {
    if (!pane.pty) return;
    try { pane.pty.kill('SIGTERM'); } catch (_) { /* already gone */ }
    setTimeout(() => {
      try { pane.pty.kill('SIGKILL'); } catch (_) { /* exited cleanly */ }
    }, 1000).unref?.();
  }
  function closePane(pane) {
    if (!pane) return;
    const tab = tabOf(pane);
    if (tab) tab.panes = tab.panes.filter((candidate) => candidate.id !== pane.id);
    panes.delete(pane.id);
    for (const stream of pane.streams) { try { stream.end(); } catch (_) { /* already closed */ } }
    pane.streams.clear();
    for (const job of pane.jobs || []) cancelJob(job);
    killPty(pane);
    if (pane.kind === 'browser' && pane.browserId) browserWorkspace.close(pane.browserId).catch(() => {});
    if (activePaneId === pane.id) {
      const next = tab && tab.panes[0];
      activePaneId = next ? next.id : null;
    }
    scheduleSave();
  }

  // ── Tracked jobs ─────────────────────────────────────────────────────────
  //
  // An ordinary, non-interactive command gets a real process with a pid, an
  // exit code, and output attributed to it. Typing into the interactive shell
  // and reading back recent output does not prove anything finished, and the
  // two operations are kept separate on purpose.

  function pruneJobs(pane) {
    while (pane.jobs.length > MAX_JOBS_PER_PANE) {
      const index = pane.jobs.findIndex((job) => job.status !== 'running');
      if (index < 0) break;
      pane.jobs.splice(index, 1);
    }
  }

  function startJob(pane, command) {
    const job = {
      id: 'j_' + crypto.randomBytes(6).toString('hex'),
      paneId: pane.id,
      command,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      child: null,
      cancelled: false,
      waiters: []
    };
    const env = paneEnvironment({
      TERM: 'dumb',
      TOWNMOUSE_API: apiUrl,
      TOWNMOUSE_TOKEN: token,
      TOWNMOUSE_TAB_ID: pane.tabId,
      TOWNMOUSE_PANE_ID: pane.id,
      TOWNMOUSE_PANES_CLI: cliPath
    });
    const shell = resolveShell();
    // A compound command's children are not killed by signalling only the
    // shell. Run the job in its own process group so cancellation and pane
    // close can terminate the whole workload.
    const child = spawn(shell, ['-lc', command], {
      cwd: pane.cwd || os.homedir(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    });
    job.child = child;
    // Pipe chunks split multi-byte characters at arbitrary byte boundaries.
    // Decode per stream so `é` is not turned into two replacement characters.
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const append = (key, text) => {
      if (!text) return;
      if (job[key].length < MAX_JOB_OUTPUT) {
        job[key] += text.slice(0, MAX_JOB_OUTPUT - job[key].length);
      }
      if (job[key].length >= MAX_JOB_OUTPUT || text.length > MAX_JOB_OUTPUT) job[key + 'Truncated'] = true;
    };
    const collect = (channel) => (chunk) => append(channel, decoders[channel].write(chunk));
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    const finish = (status, detail = {}) => {
      if (job.status !== 'running') return;
      append('stdout', decoders.stdout.end());
      append('stderr', decoders.stderr.end());
      job.status = status;
      job.endedAt = Date.now();
      job.exitCode = detail.exitCode ?? null;
      job.signal = detail.signal ?? null;
      if (detail.timedOut) job.timedOut = true;
      delete job.child;
      for (const waiter of job.waiters.splice(0)) waiter();
    };
    child.on('error', (error) => {
      job.stderr += (job.stderr ? '\n' : '') + String(error.message || error);
      finish('failed', { exitCode: null });
    });
    child.on('close', (code, signal) => {
      finish(job.cancelled ? 'cancelled' : (code === 0 ? 'completed' : 'failed'), { exitCode: code, signal });
    });
    pane.jobs.push(job);
    pane.liveJobs += 1;
    pruneJobs(pane);
    return job;
  }

  function waitForJob(job, timeoutMs) {
    if (job.status !== 'running') return Promise.resolve(job);
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(job);
      };
      const timer = setTimeout(() => {
        // The job keeps running; the caller simply learns it is not done yet.
        done();
      }, Math.max(50, Math.min(120000, Number(timeoutMs) || 30000)));
      job.waiters.push(done);
      timer.unref?.();
    });
  }

  function cancelJob(job) {
    if (job.status !== 'running' || !job.child) return false;
    job.cancelled = true;
    const child = job.child;
    const pid = child.pid;
    const signalGroup = (signal) => {
      if (process.platform !== 'win32' && pid) {
        try { process.kill(-pid, signal); return true; } catch (_) { /* fall through */ }
      }
      try { child.kill(signal); return true; } catch (_) { return false; }
    };
    signalGroup('SIGTERM');
    const escalate = setTimeout(() => { signalGroup('SIGKILL'); }, 1000);
    escalate.unref?.();
    if (typeof child.once === 'function') child.once('exit', () => clearTimeout(escalate));
    return true;
  }

  // ── Clean terminal text ──────────────────────────────────────────────────

  function cleanPaneText(pane, since) {
    const start = Math.max(pane.bufferStart, Number(since) || pane.bufferStart);
    const raw = pane.buffer.slice(start - pane.bufferStart);
    // Render at the width the output was produced at where possible; the
    // transcript renderer is what resume already uses for the same reason.
    const text = replayTranscript(raw, Math.max(20, Math.min(400, pane.cols || 120)));
    return {
      text,
      raw,
      mode: 'clean',
      cols: pane.cols,
      bufferStart: pane.bufferStart,
      offset: pane.totalOffset,
      // The ring buffer is bounded; when the requested position predates what
      // is still held, say so rather than quietly returning less.
      truncated: Number(since) > 0 && Number(since) < pane.bufferStart,
      evicted: pane.bufferStart
    };
  }

  app.get('/api/panes/bootstrap', route(async (req, res) => {
    if (req.get('Authorization')) throw Object.assign(new Error('Agent tokens cannot bootstrap the owner workspace.'), { status: 403 });
    if (!req.isOwner) throw Object.assign(new Error('Owner page required.'), { status: 403 });
    const site = req.get('Sec-Fetch-Site');
    if (site && site !== 'same-origin' && site !== 'none') throw Object.assign(new Error('Owner page required.'), { status: 403 });
    await ensureInitial();
    // ownerKey is the page's own key for this server run. The page sends it
    // from here on; it never needs the agents' token.
    res.json({ token, ownerKey: pageKey, state: state('owner'), api: apiUrl });
  }));
  app.get('/api/panes/state', auth, route(async (req, res) => { await ensureInitial(); res.json(state(req.caller)); }));

  // The instruction sheet an agent gets when it connects. It describes the
  // tools and this connection's permissions; it never enlarges them.
  app.get('/api/panes/guide', auth, route(async (req, res) => {
    const cli = {
      available: fs.existsSync(cliPath),
      path: cliPath,
      env: {
        api: 'TOWNMOUSE_API',
        token: 'TOWNMOUSE_TOKEN',
        tab: 'TOWNMOUSE_TAB_ID',
        pane: 'TOWNMOUSE_PANE_ID'
      }
    };
    res.json(buildGuide({ cli }));
  }));
  app.post('/api/panes/tabs', auth, route(async (req, res) => {
    await ensureInitial();
    // The key that asks decides whose tab it is. createdBy in the body is
    // ignored: it was how a client described itself, and trusting it let an
    // agent label a tab as the owner's.
    const createdBy = req.caller === 'owner' ? 'human' : 'agent';
    const tab = createTab(typeof req.body.title === 'string' ? req.body.title.slice(0, 80) : '', createdBy);
    const activate = req.body.activate === true || (createdBy === 'human' && req.body.activate !== false);
    if (activate) {
      activeTabId = tab.id;
      activePaneId = tab.panes[0]?.id || null;
      scheduleSave();
    }
    res.json(serializeTab(tab, req.caller));
  }));
  app.delete('/api/panes/tabs/:id', auth, route(async (req, res) => {
    const tab = tabOr404(req.params.id);
    // Closing a tab ends every pane in it, and one of the owner's panes is
    // the owner's to end however much an agent has been given on it.
    if (req.caller !== 'owner' && tab.panes.some((pane) => pane.createdBy === 'human')) {
      refuse(403, 'OWNER_ONLY', "This tab holds one of the owner's panes, so only the owner can close it.", { tabId: tab.id });
    }
    for (const pane of [...tab.panes]) closePane(pane);
    tabs.delete(tab.id);
    if (activeTabId === tab.id) {
      const next = [...tabs.values()][0];
      activeTabId = next ? next.id : null;
      activePaneId = next?.panes[0]?.id || null;
    }
    scheduleSave();
    res.json({ closed: true, state: state(req.caller) });
  }));
  app.post('/api/panes/tabs/:id/panes', auth, route(async (req, res) => {
    await ensureInitial();
    // A pane belongs to whoever opens it: the owner's page or an agent's key.
    // An agent may add a pane of its own beside the owner's; it reads nothing
    // by doing so.
    const pane = await createPane(req.params.id, req.body.kind, {
      url: req.body.url, cwd: req.body.cwd, title: req.body.title,
      cols: req.body.cols, rows: req.body.rows, start: req.body.start,
      createdBy: req.caller === 'owner' ? 'human' : 'agent'
    });
    res.json(serializePane(pane, req.caller));
  }));
  app.post('/api/panes/panes/:id/status', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'control');
    const state = String(req.body.state || '').toLowerCase();
    if (!['working', 'blocked', 'idle', 'done', 'unknown'].includes(state)) {
      res.status(400).json({ error: 'State must be working, blocked, idle, done, or unknown.' });
      return;
    }
    pane.agentState = state === 'unknown' ? null : state;
    pane.agentMessage = String(req.body.message || '').slice(0, 1000);
    pane.agentStateAt = Date.now();
    scheduleSave();
    res.json(serializePane(pane, req.caller));
  }));
  app.post('/api/panes/panes/:id/start', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'control');
    if (pane.exited) { res.status(409).json({ error: 'Terminal pane has exited.' }); return; }
    if (!pane.pty) {
      pane.cols = clampCols(req.body.cols);
      pane.rows = clampRows(req.body.rows);
      startPanePty(pane);
      scheduleSave();
    }
    res.json(serializePane(pane, req.caller));
  }));
  app.post('/api/panes/tabs/:id/reorder', auth, route(async (req, res) => {
    const tab = tabOr404(req.params.id);
    const from = tab.panes.findIndex((pane) => pane.id === req.body.paneId);
    if (from < 0) { res.status(404).json({ error: 'Pane not found in this tab.' }); return; }
    // An agent may arrange its own panes, not the owner's.
    requireOwner(tab.panes[from], req.caller, 'move');
    const to = Math.max(0, Math.min(tab.panes.length - 1, Math.round(Number(req.body.index))));
    if (!Number.isFinite(to) || to === from) { res.json(state(req.caller)); return; }
    const [pane] = tab.panes.splice(from, 1);
    tab.panes.splice(to, 0, pane);
    scheduleSave();
    res.json(state(req.caller));
  }));
  app.delete('/api/panes/panes/:id', auth, route(async (req, res) => {
    const pane = paneOr404(req.params.id);
    requireOwner(pane, req.caller, 'close');
    closePane(pane);
    res.json({ closed: true, state: state(req.caller) });
  }));
  app.post('/api/panes/active', auth, route(async (req, res) => {
    // What is active is what the person is looking at and typing into. An
    // agent may bring one of its own panes forward to show it; it may not
    // move the person onto one of the owner's panes.
    const pane = req.body.paneId ? panes.get(req.body.paneId) : null;
    const tab = req.body.tabId ? tabs.get(req.body.tabId) : null;
    if (req.caller !== 'owner') {
      if (pane && pane.createdBy === 'human') requireOwner(pane, req.caller, 'bring');
      if (tab && !tab.panes.some((candidate) => candidate.createdBy === 'agent')) {
        refuse(403, 'OWNER_ONLY', "This tab holds only the owner's panes, so only the owner can switch to it.", { tabId: tab.id });
      }
    }
    if (req.body.tabId && tabs.has(req.body.tabId)) activeTabId = req.body.tabId;
    if (req.body.paneId && panes.has(req.body.paneId)) activePaneId = req.body.paneId;
    scheduleSave();
    res.json(state(req.caller));
  }));

  // ── The grant, and the one way an agent asks for it ──────────────────────

  // Only the owner changes what an agent may do on one of the owner's panes.
  // Setting a level also answers any pending ask, and lowering one ends what
  // agents already hold on the pane (see setGrant).
  app.post('/api/panes/panes/:id/permission', auth, route(async (req, res) => {
    const pane = paneOr404(req.params.id);
    if (req.caller !== 'owner') refuse(403, 'OWNER_ONLY', 'Only the owner can change what an agent may do on a pane.', { paneId: pane.id, agentAccess: agentAccess(pane) });
    if (pane.createdBy === 'agent') refuse(409, 'AGENT_PANE', 'An agent opened this pane, so agents always have control of it. To keep a pane private, open one of your own.', { paneId: pane.id });
    const level = String(req.body.permission || '');
    if (!Object.hasOwn(ACCESS, level)) { res.status(400).json({ error: 'Agent access must be private, view, or control.' }); return; }
    setGrant(pane, level);
    res.json(state(req.caller));
  }));

  // An agent asks for access to one of the owner's panes. The ask appears on
  // that pane for the owner to answer. It clears itself unanswered, and a pane
  // the owner just said not now to cannot be asked about for a while.
  app.post('/api/panes/panes/:id/request-access', auth, route(async (req, res) => {
    const pane = paneOr404(req.params.id);
    if (req.caller === 'owner') refuse(403, 'AGENT_ONLY', 'The owner does not ask: set the pane\'s agent access instead.', { paneId: pane.id });
    if (pane.createdBy === 'agent') refuse(409, 'AGENT_PANE', 'Agents already have control of this pane; there is nothing to ask for.', { paneId: pane.id });
    const level = String(req.body.level || '');
    if (!Object.hasOwn(ACCESS, level) || level === 'private') { res.status(400).json({ error: 'Ask for view or control.' }); return; }
    const access = agentAccess(pane);
    if (ACCESS[access.level] >= ACCESS[level]) {
      refuse(409, 'ALREADY_GRANTED', `Agents already have ${access.label} on this pane; there is nothing to ask for.`, { paneId: pane.id, agentAccess: access });
    }
    const pending = currentRequest(pane);
    if (pending && ACCESS[pending.level] >= ACCESS[level]) {
      // The same ask, or a smaller one, is already waiting: one prompt per pane.
      res.json(serializePane(pane, req.caller));
      return;
    }
    if (recentlyDeclined(pane)) {
      refuse(409, 'DECLINED', `The owner said not now to ${ACCESS_LABEL[pane.accessDeclined.level]} on this pane a moment ago, so this pane cannot be asked about yet. Finish without it, or wait for the owner to change what an agent may do there.`, { paneId: pane.id, agentAccess: access });
    }
    const message = String(req.body.message || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    pane.accessRequest = { level, message, at: Date.now() };
    res.json(serializePane(pane, req.caller));
  }));

  // The owner dismisses an ask ("not now": the grant is left as it is), or an
  // agent withdraws its own.
  app.delete('/api/panes/panes/:id/request-access', auth, route(async (req, res) => {
    const pane = paneOr404(req.params.id);
    if (req.caller === 'owner' && pane.accessRequest) {
      pane.accessDeclined = { level: pane.accessRequest.level, at: Date.now() };
    }
    pane.accessRequest = null;
    res.json(serializePane(pane, req.caller));
  }));

  // ── Browser panes ────────────────────────────────────────────────────────
  //
  // Reading a page (the picture, the catalog, the text, a wait) needs View
  // only. Moving it (an address, an action, a dialog, its size) needs Allow
  // control. Each route checks before the work and again after it, because a
  // grant can be lowered while a capture or a wait is running.

  // Lookup in the order that tells an agent least: a missing pane, then
  // whether this caller may use it, and only then whether it is a browser.
  function browserPane(paneId, caller, need) {
    const pane = paneOr404(paneId);
    requireAccess(pane, caller, need);
    if (pane.kind !== 'browser') throw Object.assign(new Error('Browser pane required.'), { status: 400 });
    return pane;
  }
  function terminalPane(paneId, caller, need) {
    const pane = paneOr404(paneId);
    requireAccess(pane, caller, need);
    if (pane.kind !== 'terminal') throw Object.assign(new Error('Terminal pane required.'), { status: 400 });
    return pane;
  }

  app.post('/api/panes/panes/:id/url', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'control');
    const browser = await browserWorkspace.navigate(pane.browserId, req.body.url);
    requireAccess(pane, req.caller, 'control');
    pane.url = browser.url;
    if (!pane.titleLocked) pane.title = browser.title || pane.title;
    scheduleSave();
    res.json(serializePane(pane, req.caller));
  }));
  app.post('/api/panes/panes/:id/browser/action', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'control');
    const outcome = await browserWorkspace.action(pane.browserId, req.body.action, req.body, {
      // Actions queue behind captures and navigations. This is checked again
      // inside the queue, so a grant lowered a moment ago stops the action.
      authorize: () => requireAccess(pane, req.caller, 'control')
    });
    requireAccess(pane, req.caller, 'control');
    pane.url = outcome.url;
    if (!pane.titleLocked) pane.title = outcome.title || pane.title;
    if (!['click', 'type', 'key', 'scroll', 'select', 'setValue', 'selectAt', 'setValueAt', 'hover', 'drag'].includes(req.body.action)) scheduleSave();
    // The action result is nested so it cannot be mistaken for the pane's
    // program status; those are three different meanings of "status".
    res.status(outcome.httpStatus || 200).json({
      ...serializePane(pane, req.caller),
      // Flat `control` stays for the human viewer's picker overlay.
      control: outcome.control || null,
      action: {
        ok: outcome.ok,
        status: outcome.status,
        message: outcome.message || null,
        warning: outcome.warning || null,
        target: outcome.target || null,
        control: outcome.control || null,
        observationId: outcome.observationId || null
      }
    });
  }));
  app.post('/api/panes/panes/:id/browser/reopen', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'control');
    const previous = pane.browserId;
    const browser = await browserWorkspace.create(pane.createdBy === 'agent' ? 'agent' : 'human', req.body.url);
    browserWorkspace.grant(browser.id, agentAccess(pane).level);
    pane.browserId = browser.id;
    pane.url = browser.url && browser.url !== 'about:blank' ? browser.url : 'about:blank';
    if (!pane.titleLocked) pane.title = browser.title || 'Browser';
    if (previous) await browserWorkspace.close(previous).catch(() => {});
    scheduleSave();
    res.json(serializePane(pane, req.caller));
  }));
  app.post('/api/panes/panes/:id/browser/dialog', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'control');
    const browser = await browserWorkspace.respondDialog(pane.browserId, req.body.action, req.body.text);
    requireAccess(pane, req.caller, 'view');
    res.json(browser);
  }));
  // A viewer sends `watch`: `watch=1` while its pane is on screen (the request
  // waits for the next picture, up to `wait` ms), `watch=0` for its title,
  // address and page prompt only. Without `watch` a picture is taken for the
  // caller there and then; an agent's `observe` takes its own, separately.
  app.get('/api/panes/panes/:id/browser/snapshot', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'view');
    const snap = await browserWorkspace.snapshot(pane.browserId, browserWorkspace.viewerRequest(req, res));
    if (!snap) return; // The viewer went away while its request waited.
    requireAccess(pane, req.caller, 'view');
    pane.url = snap.url;
    if (!pane.titleLocked) pane.title = snap.title || pane.title;
    res.json(snap);
  }));
  app.get('/api/panes/panes/:id/browser/observe', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'view');
    const observed = await browserWorkspace.observe(pane.browserId, {
      elements: req.query.elements === '1' || req.query.elements === 'true',
      max: req.query.max
    });
    requireAccess(pane, req.caller, 'view');
    pane.url = observed.url;
    if (!pane.titleLocked) pane.title = observed.title || pane.title;
    res.json(observed);
  }));
  app.get('/api/panes/panes/:id/browser/elements', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'view');
    const catalogued = await browserWorkspace.elements(pane.browserId, { max: req.query.max });
    requireAccess(pane, req.caller, 'view');
    pane.url = catalogued.url;
    if (!pane.titleLocked) pane.title = catalogued.title || pane.title;
    res.json(catalogued);
  }));
  app.post('/api/panes/panes/:id/browser/wait', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'view');
    const waited = await browserWorkspace.wait(pane.browserId, req.body || {}, {
      interrupted: () => !hasAccess(pane, req.caller, 'view')
    });
    requireAccess(pane, req.caller, 'view');
    res.json(waited);
  }));
  app.post('/api/panes/panes/:id/browser/sizing', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'control');
    const size = await browserWorkspace.sizing(pane.browserId, req.body.mode, req.body);
    requireAccess(pane, req.caller, 'view');
    res.json(size);
  }));
  app.get('/api/panes/panes/:id/browser/content', auth, route(async (req, res) => {
    const pane = browserPane(req.params.id, req.caller, 'view');
    const browser = browserWorkspace.get(pane.browserId);
    if (!browser) { res.status(404).json({ error: 'Browser pane no longer exists.' }); return; }
    const info = await browserWorkspace.content(pane.browserId, { limit: req.query.limit });
    requireAccess(pane, req.caller, 'view');
    res.json({
      url: info.url,
      title: info.title || browser.title || pane.title,
      text: info.text,
      totalLength: info.totalLength,
      truncated: info.truncated,
      frameCount: info.frameCount,
      frames: info.frames
    });
  }));
  // ── Terminal panes ────────────────────────────────────────────────────────
  //
  // Reading a terminal (the stream, the buffer, screen text, a wait, a job's
  // output) needs View only. Writing to it (input, keys, a typed line, a job,
  // a status) needs Allow control. Resizing and closing stay the owner's.

  app.get('/api/panes/panes/:id/stream', auth, (req, res) => {
    let pane;
    try { pane = terminalPane(req.params.id, req.caller, 'view'); }
    catch (error) {
      // This route writes its own response, so the refusal is written here.
      res.status(error.status || 400).json(error.body || { error: error.message });
      return;
    }
    if (activeStreams >= MAX_ACTIVE_STREAMS) {
      res.status(429).json({ error: 'Terminal stream capacity reached; polling this pane.' });
      return;
    }
    activeStreams++;
    let ping = null;
    let closed = false;
    const end = () => {
      if (closed) return;
      closed = true;
      if (ping) clearInterval(ping);
      pane.streams.delete(res);
      activeStreams = Math.max(0, activeStreams - 1);
    };
    // Register cleanup before the first write so a client that vanishes during
    // the handshake cannot leak a stream slot forever.
    req.on('close', end);
    res.on('close', end);
    // Lowering the grant ends the streams agents are reading on this pane.
    res.paneViewer = req.caller;
    res.endPaneStream = () => { try { res.end(); } catch (_) { /* already gone */ } end(); };
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    let since = Math.max(0, Number(req.query.since) || 0);
    if (since < pane.bufferStart) since = pane.bufferStart;
    sendStreamEvent(res, `data: ${JSON.stringify({ data: pane.buffer.slice(since - pane.bufferStart), offset: pane.totalOffset, exited: pane.exited })}\n\n`);
    pane.streams.add(res);
    ping = setInterval(() => {
      if (!res._sseBlocked) {
        try { res.write(': ping\n\n'); } catch (_) { /* client vanished */ }
      }
    }, 15000);
    ping.unref?.();
  });
  app.get('/api/panes/panes/:id/read', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'view');
    let since = Math.max(0, Number(req.query.since) || 0);
    if (since < pane.bufferStart) since = pane.bufferStart;
    res.json({ data: pane.buffer.slice(since - pane.bufferStart), offset: pane.totalOffset, exited: pane.exited });
  }));
  app.post('/api/panes/panes/:id/input', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'control');
    if (!pane.pty) { res.status(400).json({ error: 'Terminal pane required.' }); return; }
    pane.pty.write(String(req.body.data ?? ''));
    res.json({ ok: true });
  }));
  app.post('/api/panes/panes/:id/keys', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'control');
    if (!pane.pty) { res.status(400).json({ error: 'Terminal pane required.' }); return; }
    const keys = Array.isArray(req.body.keys) ? req.body.keys : [req.body.key];
    if (!keys.length || keys.length > 32) { res.status(400).json({ error: 'Send between 1 and 32 keys.' }); return; }
    const sequence = keys.map(keySequence).join('');
    if (sequence.length > 4096) { res.status(400).json({ error: 'Key sequence is too large.' }); return; }
    pane.pty.write(sequence);
    res.json({ ok: true, bytes: sequence.length });
  }));
  app.get('/api/panes/panes/:id/wait', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'view');
    const timeout = Math.max(100, Math.min(120000, Number(req.query.timeout) || 30000));
    const since = req.query.since === undefined ? pane.totalOffset : Math.max(0, Number(req.query.since) || 0);
    const match = typeof req.query.match === 'string' ? req.query.match : '';
    const pattern = typeof req.query.regex === 'string' ? req.query.regex : '';
    const idleMs = Math.max(0, Math.min(120000, Number(req.query.idleMs) || 0));
    const state = typeof req.query.state === 'string' ? req.query.state.toLowerCase() : '';
    if (state && !['working', 'blocked', 'idle', 'done', 'unknown'].includes(state)) {
      res.status(400).json({ error: 'Unknown agent state.' });
      return;
    }
    if (!match && !pattern && !idleMs && !state) {
      res.status(400).json({ error: 'Provide match, regex, idleMs, or state.' });
      return;
    }
    // A client-supplied regex is evaluated in a worker thread so a pattern with
    // catastrophic backtracking can be terminated instead of freezing the
    // event loop every other request shares.
    let matcher = null;
    if (pattern) {
      const created = createPatternMatcher(pattern);
      if (created.error) { res.status(400).json({ error: created.error }); return; }
      matcher = created;
    }
    const started = Date.now();
    let result;
    try {
      result = await new Promise((resolve) => {
        let finished = false;
        const finish = (payload) => {
          if (finished) return;
          finished = true;
          resolve(payload);
        };
        const snapshot = (matched, reason) => {
          const data = pane.buffer.slice(Math.max(0, since - pane.bufferStart));
          finish({
            matched, reason,
            data: data.slice(-100000),
            offset: pane.totalOffset,
            idleMs: Math.max(0, Date.now() - pane.lastOutputAt),
            agentState: pane.agentState,
            agentMessage: pane.agentMessage,
            elapsedMs: Date.now() - started
          });
        };
        res.on('close', () => finish({ aborted: true }));
        const run = async () => {
          while (!finished) {
            // A wait can hold a caller for two minutes. If the owner takes
            // the pane back in that time, the wait ends with nothing rather
            // than answering a question about a pane it may no longer read.
            if (!hasAccess(pane, req.caller, 'view')) return finish({ aborted: true });
            const data = pane.buffer.slice(Math.max(0, since - pane.bufferStart));
            if (state && pane.agentState === (state === 'unknown' ? null : state)) return snapshot(true, 'state');
            if (match && data.includes(match)) return snapshot(true, 'match');
            if (matcher) {
              try {
                if (await matcher.test(data)) return snapshot(true, 'match');
              } catch (error) {
                return finish({ error: error.message, status: error.status || 400 });
              }
            }
            if (idleMs && Date.now() - pane.lastOutputAt >= idleMs) return snapshot(true, 'idle');
            if (Date.now() - started >= timeout) return snapshot(false, 'timeout');
            await new Promise((next) => setTimeout(next, 100));
          }
        };
        void run();
      });
    } finally {
      if (matcher) matcher.close();
    }
    if (result && result.error) {
      if (!res.writableEnded) res.status(result.status || 400).json({ error: result.error });
      return;
    }
    requireAccess(pane, req.caller, 'view');
    if (!res.writableEnded) res.json(result);
  }));
  app.post('/api/panes/panes/:id/resize', auth, route(async (req, res) => {
    // A pane's size is how the owner's viewer lays it out; an agent does not
    // rearrange what the person is looking at.
    const pane = paneOr404(req.params.id);
    requireOwner(pane, req.caller, 'resize');
    if (pane.kind === 'browser') {
      const size = await browserWorkspace.setViewport(pane.browserId, req.body.width, req.body.height);
      res.json(size);
      return;
    }
    pane.cols = clampCols(req.body.cols);
    pane.rows = clampRows(req.body.rows);
    if (!pane.pty) {
      // A deferred pane is about to start at these measured dimensions.
      res.json({ cols: pane.cols, rows: pane.rows });
      return;
    }
    // Let output the shell wrote before this request be read first, so that the
    // point named below is exact. A viewer shows what came before that point at
    // the width the shell had (see public/panes.mjs, a terminal that opened at
    // the shell's width), and is fitted to its pane afterwards.
    await new Promise((resolve) => setImmediate(resolve));
    pane.maxCols = Math.max(pane.maxCols || 0, pane.cols);
    pane.pty.resize(pane.cols, pane.rows);
    res.json({ cols: pane.cols, rows: pane.rows, offset: pane.totalOffset });
  }));
  app.get('/api/panes/panes/:id/text', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'view');
    const mode = req.query.mode === 'raw' ? 'raw' : 'clean';
    const since = req.query.since === undefined ? pane.bufferStart : Number(req.query.since);
    if (mode === 'raw') {
      const start = Math.max(pane.bufferStart, Number(since) || pane.bufferStart);
      res.json({
        mode: 'raw',
        text: pane.buffer.slice(start - pane.bufferStart),
        offset: pane.totalOffset,
        bufferStart: pane.bufferStart,
        truncated: Number(since) > 0 && Number(since) < pane.bufferStart
      });
      return;
    }
    const clean = cleanPaneText(pane, since);
    res.json({
      mode: 'clean',
      text: clean.text,
      cols: clean.cols,
      offset: clean.offset,
      bufferStart: clean.bufferStart,
      truncated: clean.truncated
    });
  }));

  app.post('/api/panes/panes/:id/jobs', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'control');
    const command = String(req.body.command || '').replace(/\r?\n$/, '');
    if (!command.trim()) { res.status(400).json({ error: 'command must not be empty.' }); return; }
    if (command.length > 10000) { res.status(400).json({ error: 'command is too long.' }); return; }
    const job = startJob(pane, command);
    const wait = req.body.wait !== false;
    if (wait) await waitForJob(job, req.body.timeoutMs);
    // The wait can last two minutes. The command was started with the grant
    // the agent had; its output leaves only if the agent may still read.
    requireAccess(pane, req.caller, 'view');
    scheduleSave();
    res.status(202).json(serializeJob(job));
  }));

  app.get('/api/panes/panes/:id/jobs/:jobId', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'view');
    const job = pane.jobs.find((candidate) => candidate.id === req.params.jobId);
    if (!job) { res.status(404).json({ error: 'Job not found.' }); return; }
    res.json(serializeJob(job));
  }));

  app.delete('/api/panes/panes/:id/jobs/:jobId', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'control');
    const job = pane.jobs.find((candidate) => candidate.id === req.params.jobId);
    if (!job) { res.status(404).json({ error: 'Job not found.' }); return; }
    const cancelled = cancelJob(job);
    res.json({ cancelled, job: serializeJob(job) });
  }));

  app.post('/api/panes/panes/:id/command', auth, route(async (req, res) => {
    const pane = terminalPane(req.params.id, req.caller, 'control');
    if (!pane.pty) { res.status(400).json({ error: 'Terminal pane required.' }); return; }
    const command = String(req.body.command || '').replace(/\r?\n$/, '');
    pane.pty.write(command + '\n');
    await new Promise((resolve) => setTimeout(resolve, Number(req.body.waitMs) || 300));
    requireAccess(pane, req.caller, 'view');
    // This proves the line was written and shows recent output. It does not
    // prove the command finished; use POST /jobs for that.
    res.json({
      ok: true,
      confirmed: false,
      note: 'The line was typed into the interactive terminal. For a tracked completion and exit code, use POST /api/panes/panes/<id>/jobs.',
      output: pane.buffer.slice(-4000),
      offset: pane.totalOffset
    });
  }));

  async function closeAll() {
    // Stop new debounced writes before the final snapshot. saveState itself
    // does not schedule, so the explicit save below still lands.
    shuttingDown = true;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (restored) await saveState().catch(() => { /* best effort on shutdown */ });
    for (const pane of [...panes.values()]) {
      for (const job of pane.jobs || []) cancelJob(job);
      killPty(pane);
      if (pane.kind === 'browser' && pane.browserId) {
        await browserWorkspace.close(pane.browserId).catch(() => {});
      }
    }
    panes.clear();
    tabs.clear();
  }

  // auth and route are shared with the shell-session API in server.js, so
  // every workspace route has one definition of "who may call" and of errors.
  return { closeAll, state, auth, route };
}

module.exports = { installWorkspacePanes };
