'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const http = require('http');
const os = require('os');
const { resolveShell } = require('./shell-resolve');
const { replayTranscript } = require('./replay-text');
const fs = require('fs');
const { spawn } = require('child_process');

const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const { ensurePtyHelpers, isTerminalEngineError, terminalEngineHelp } = require('./pty-permissions');

// The terminal engine is native. If it is missing (npm 12 skips dependency
// install scripts; node-pty has no Linux prebuild) the useful answer is the
// remedy, not a require stack.
let pty;
try {
  pty = require('node-pty');
} catch (error) {
  if (isTerminalEngineError(error)) {
    console.error(terminalEngineHelp(process.platform, error.message));
    process.exit(78);
  }
  throw error;
}

// ─── Constants ────────────────────────────────────────────────────────────────

// Port 11001 belongs to TerminalOne, the engine Townmouse embeds, so the two
// products can run on one machine.
const PORT = process.env.PORT || 11002;
// Loopback by default. Docker sets HOST=0.0.0.0 because a container's
// loopback is not reachable from the host; publish that port to loopback only.
const HOST = process.env.HOST || '127.0.0.1';
const { createRequestBoundary } = require('./request-boundary');
const { installStaticDependencies } = require('./static-deps');
const isTrustedRequest = createRequestBoundary(PORT, process.env.TERMINALONE_TRUSTED_ORIGINS || '');
const MAX_CONCURRENT_SESSIONS = 10;
// Reported by the health check, so a running copy can say which version it is.
const APP_VERSION = require('../package.json').version;

// Input typed in the moment between the socket opening and the shell existing
// used to be discarded without a word, which read as "my typing does not work"
// until the user pressed the key again. Hold it instead and flush on spawn.
const MAX_PENDING_INPUT = 8192;
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 1_000;
const MAX_COLS = 500;
const MAX_ROWS = 200;
const STT_MAX_CHUNK_BYTES = 512 * 1024;
const STT_MAX_UTTERANCE_BYTES = 8 * 1024 * 1024;
const STT_TIMEOUT_MS = Number(process.env.TERMINALONE_STT_TIMEOUT_MS || 60_000);

// Voice settings live in the member's home so any STT command and model can be
// chosen without environment variables. Audio is staged under the cache dir so
// it never lands in the shared system temp directory.
const VOICE_CONFIG_PATH = path.join(os.homedir(), '.config', 'terminalone', 'voice.json');
const VOICE_TMP_BASE = path.join(os.homedir(), '.cache', 'terminalone');
const VOICE_DEFAULT_ARGS = '{audio} --model {model} --language {language} --output_format txt --output_dir {dir} --verbose False --fp16 False';
const VOICE_PLACEHOLDERS = new Set(['audio', 'model', 'language', 'dir', 'base', 'output']);

// A session is a shell the person or an agent opened on purpose. It keeps
// running while nobody views it (output is buffered in a ring and replayed on
// resume) until it is closed, its shell exits, or the app stops. It used to be
// killed five minutes after the last viewer left, which silently destroyed
// every shell the person had merely switched away from.
const SESSION_NAME_MAX = 40;
// An agent's "show this session" request only counts as fresh for this long.
const ACTIVATION_TTL_MS = 60 * 1000;
// Minted per process. A page that reconnects to a different epoch knows the
// app was restarted, which is not the same thing as one session being closed.
const SESSION_EPOCH = crypto.randomUUID();

// A shell that cannot start exits immediately. Respawning it without a limit
// produced roughly 26 respawns per second, indefinitely, and looked like a
// frozen terminal. Count rapid exits, back off, then stop and explain.
const RAPID_EXIT_MS = 1500;
const MAX_RAPID_RESPAWNS = 5;
const RESPAWN_BASE_MS = 100;
const RESPAWN_MAX_MS = 5000;
// The shell's recent output is kept so that every rejoin can show it: the
// most recent RESUME_BUFFER_MAX characters (measured 2026-11-29: rebuilding a
// replay from that much costs about 20 ms on the server). Eviction is done in
// batches of about RESUME_BUFFER_EVICTION so it runs once per that much output
// rather than on every piece the terminal engine delivers. Small pieces are
// gathered into blocks of about RESUME_BLOCK.
const RESUME_BUFFER_MAX = 512 * 1024;
const RESUME_BUFFER_EVICTION = 64 * 1024;
const RESUME_BLOCK = 16 * 1024;
// When eviction cuts a line, the rest of that line is dropped, up to this far.
const RESUME_LINE_TRIM_MAX = 4096;
// Instructions in a shell's output that do something on the page as soon as
// they are shown: OSC 52 sets the clipboard, OSC 777 raises a notification.
// They act the first time their output is shown. Output is now replayed at
// every rejoin, so a replay of output shown before must not carry them, or
// every rejoin would overwrite the clipboard with something old.
const SIDE_EFFECT_SEQUENCE = /\x1b\](?:52;[cCsS];[A-Za-z0-9+/=]*|777;[^\x07\x1b]*)(?:\x07|\x1b\\)/g;

// ─── In-memory state ──────────────────────────────────────────────────────────

/** @type {Map<string, Session>} */
const activeSessions = new Map();

/** @type {Map<string, NodeJS.Timeout>} */
const pingTimers = new Map();

/** @type {Map<string, NodeJS.Timeout>} */
const pongTimers = new Map();

// Session registry. `activeSessions` also holds the short-lived placeholder a
// connection starts as; only sessions with `listed` set ever had a shell and
// only those are counted, listed or closed.
/** The session a viewer attached to most recently. */
let activeSessionId = null;
/** Creation order, for the default "Shell N" names. Never reused in one run. */
let sessionCounter = 0;
/** The newest explicit "show this session" request, if it is still fresh. */
let activation = null;
let activationSeq = 0;

// ─── Structured logger ───────────────────────────────────────────────────────

/** @param {'info'|'warn'|'error'} level */
function log(level, sessionId, msg, meta = {}) {
  const entry = { ts: new Date().toISOString(), level, sessionId: sessionId || null, msg, ...meta };
  if (level === 'error') console.error(JSON.stringify(entry));
  else console.log(JSON.stringify(entry));
}

const info = (id, msg, m) => log('info', id, msg, m);
const warn = (id, msg, m) => log('warn', id, msg, m);
const error = (id, msg, m) => log('error', id, msg, m);

// ─── Input validation ────────────────────────────────────────────────────────

/** @returns {{ cols: number, rows: number }} */
function clampDims(cols, rows) {
  return {
    cols: Math.max(1, Math.min(Math.floor(Number(cols)) || 120, MAX_COLS)),
    rows: Math.max(1, Math.min(Math.floor(Number(rows)) || 40, MAX_ROWS))
  };
}

/** Count sessions running a live shell, optionally excluding one id. */
function countRealShells(excludeId) {
  let n = 0;
  for (const s of activeSessions.values()) {
    if (s.id === excludeId) continue;
    if (s.ptyProcess && !s.processExited) n += 1;
  }
  return n;
}

// ─── Session registry ────────────────────────────────────────────────────────
// One description of "which shells exist". The page's row, its Sessions list,
// /health and the agent API are all read from here, so they cannot disagree.

/** The record every connection and every agent-created session starts from. */
function newSessionRecord(ws, createdBy = 'human') {
  return {
    id: uuidv4(),
    command: resolveShell(),
    ptyProcess: undefined,
    sessionActive: true,
    processExited: false,
    ws,
    startedAt: null,
    // The shell's recent output, kept for every rejoin (see bufferOutput).
    // `outputChars` counts all of it ever, so the retained part starts at
    // outputChars - outputBuffered.
    outputBlocks: [],
    outputPieces: [],
    outputPending: 0,
    outputBuffered: 0,
    // Output before this offset, counted like `outputChars`, has been shown
    // to a viewer, live or in a replay. See withoutRepeatedEffects.
    shownUpTo: 0,
    lastCols: 120,
    lastRows: 40,
    lastDataCols: null,
    lastDataRows: null,
    widthChanged: false,
    outputChars: 0,
    resizeMarkers: [],
    sockets: ws ? new Set([ws]) : new Set(),
    userClosed: false,
    // Set the first time a shell starts; only then is the session listed.
    listed: false,
    name: '',
    createdBy,
    createdAt: null,
    lastViewedAt: null
  };
}

/** @returns {{ ok: true, value: string } | { ok: false, error: string }} */
function validSessionName(value) {
  if (typeof value !== 'string') return { ok: false, error: 'name must be a string' };
  const name = value.trim();
  if (!name) return { ok: false, error: 'name must not be empty' };
  if (name.length > SESSION_NAME_MAX) return { ok: false, error: `name must be at most ${SESSION_NAME_MAX} characters` };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: 'name must not contain control characters' };
  return { ok: true, value: name };
}

function nameInUse(name, exceptId) {
  for (const s of activeSessions.values()) {
    if (s.listed && s.id !== exceptId && s.name === name) return true;
  }
  return false;
}

function listedSessions() {
  return [...activeSessions.values()].filter((s) => s.listed);
}

function openSockets(session) {
  return [...(session.sockets || [])].filter((socket) => socket.readyState === WebSocket.OPEN);
}

/** The session a viewer looked at most recently, other than `exceptId`. */
function mostRecentlyViewed(exceptId) {
  let best = null;
  for (const s of listedSessions()) {
    if (s.id === exceptId) continue;
    if (!best || (s.lastViewedAt || 0) > (best.lastViewedAt || 0)) best = s;
  }
  return best;
}

function serializeSession(s) {
  return {
    id: s.id,
    name: s.name,
    command: s.command || resolveShell(),
    cwd: s.shellCwd || null,
    createdBy: s.createdBy,
    createdAt: s.createdAt,
    startedAt: s.startedAt || null,
    lastViewedAt: s.lastViewedAt,
    viewers: openSockets(s).length,
    active: s.id === activeSessionId,
    status: s.processExited ? 'restarting' : 'running'
  };
}

/**
 * Everything a client needs to draw the row. Who is asking decides how much
 * of it they see, as with panes. The owner's page sees every shell. An agent
 * sees the shells agents started, in row order, and of the owner's shells only
 * how many there are (`ownerStarted`): no id, name or folder. `activeSessionId`
 * and `activation` refer to a shell the caller may see, or are null.
 * `activation` is an explicit request to show a shell, while it is still fresh.
 * @param {'owner'|'agent'} viewer
 */
function sessionState(viewer = 'owner') {
  const all = listedSessions();
  const shown = viewer === 'agent' ? all.filter((s) => s.createdBy === 'agent') : all;
  const seen = new Set(shown.map((s) => s.id));
  const state = {
    epoch: SESSION_EPOCH,
    sessions: shown.map(serializeSession),
    activeSessionId: activeSessionId && seen.has(activeSessionId) ? activeSessionId : null,
    max: MAX_CONCURRENT_SESSIONS
  };
  if (viewer === 'agent') state.ownerStarted = all.length - shown.length;
  const current = activation && Date.now() - activation.at <= ACTIVATION_TTL_MS && seen.has(activation.id)
    ? activation
    : null;
  state.activation = current ? { seq: current.seq, id: current.id, at: current.at } : null;
  return state;
}

/** Tell every attached page what exists now. `except` just received its own copy. */
function broadcastSessions(except) {
  const data = JSON.stringify({ type: 'sessions', ...sessionState() });
  let reached = 0;
  for (const s of activeSessions.values()) {
    for (const socket of s.sockets || []) {
      if (socket === except || socket.readyState !== WebSocket.OPEN) continue;
      try { socket.send(data); reached += 1; } catch (_) { /* its close handler cleans up */ }
    }
  }
  return reached;
}

function sendSessionState(ws) {
  sendToSocket(ws, { type: 'sessions', ...sessionState() });
}

/**
 * Start a session nobody is viewing yet: an agent opening a shell for the
 * person, or a fresh shell with a chosen name.
 * @param {{ cwd?: string, name?: string, createdBy: 'human'|'agent', activate?: boolean }} options
 * @returns {Session}
 */
function createSession({ cwd, name, createdBy, activate }) {
  const session = newSessionRecord(null, createdBy);
  session.sessionActive = false;
  session.name = name || '';
  activeSessions.set(session.id, session);
  if (!spawnShell(session, cwd)) {
    activeSessions.delete(session.id);
    throw Object.assign(new Error('The shell could not be started.'), { status: 500 });
  }
  info(session.id, 'Session created', { createdBy, name: session.name });
  if (activate) activateSession(session);
  broadcastSessions();
  return session;
}

// An explicit "show this session" request. Every open terminal page follows
// it once, while it is fresh; the person asked for it.
function activateSession(session) {
  activationSeq += 1;
  activation = { seq: activationSeq, id: session.id, at: Date.now() };
  activeSessionId = session.id;
}

/** @param {import('ws').WebSocket} ws @param {string} code @param {string} message @param {string|null} id */
function wsError(ws, code, message, id) {
  if (ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ type: 'error', code, message })); }
    catch (e) { error(id, 'WS send error failed', { code, err: e.message }); }
  }
}

/** Send one JSON message to one socket if it is open. */
function sendToSocket(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try { ws.send(JSON.stringify(payload)); return true; }
  catch (_) { return false; }
}

/** Send a JSON message to every window currently attached to a session. */
function sendToSession(session, payload) {
  const sockets = session.sockets && session.sockets.size
    ? session.sockets
    : (session.ws ? new Set([session.ws]) : new Set());
  let sent = false;
  const data = JSON.stringify(payload);
  for (const ws of sockets) {
    if (!ws || ws.readyState !== WebSocket.OPEN) continue;
    try { ws.send(data); sent = true; }
    catch (e) { error(session.id, 'WS send failed', { err: e.message }); }
  }
  return sent;
}

// ─── Output ring buffer ──────────────────────────────────────────────────────

/** Where the next line starts at or after `from`; `from` when no line ends
 *  within RESUME_LINE_TRIM_MAX. */
function lineStartAt(text, from) {
  const end = text.indexOf('\n', from);
  return end >= 0 && end < from + RESUME_LINE_TRIM_MAX ? end + 1 : from;
}

/**
 * Forget the resize markers that fell out of the ring. Of those before the
 * retained output only the last still matters: it is the width that output
 * starts at. Markers are recorded in order, so this stops at that one.
 * @param {Session} session
 * @param {number} start  Offset, from the shell's first character, of the
 *   first retained character.
 */
function pruneResizeMarkers(session, start) {
  const markers = session.resizeMarkers;
  let drop = 0;
  while (drop < markers.length - 1 && markers[drop + 1].at <= start) drop += 1;
  if (drop > 0) markers.splice(0, drop);
}

/**
 * Append PTY output to the session's ring: the most recent output, at most
 * RESUME_BUFFER_MAX characters, kept for every rejoin.
 *
 * The terminal engine delivers small pieces (measured 2026-11-29: 30 to 60
 * characters is typical and none is longer than 1024), so pieces are gathered
 * into blocks and blocks are evicted in batches. Buffering is then a
 * constant-time append per piece. The ring used to be one string cut on every
 * append once full, about a tenth of a millisecond a time, which held a busy
 * shell nobody was watching to about ten thousand pieces a second; and a rejoin
 * used to empty it, so a second rejoin showed only what was printed since.
 *
 * Offsets in `outputChars` and `resizeMarkers` count from the shell's first
 * character and never reset. The retained output is the tail that ends at
 * `outputChars` and is `outputBuffered` long, and always begins at a line
 * start.
 * @param {Session} session
 * @param {string} data
 */
function bufferOutput(session, data) {
  const buffered = session.outputBuffered + data.length;
  session.outputBuffered = buffered;
  session.outputPieces.push(data);
  session.outputPending += data.length;
  if (session.outputPending >= RESUME_BLOCK || buffered > RESUME_BUFFER_MAX) {
    session.outputBlocks.push(session.outputPieces.join(''));
    session.outputPieces.length = 0;
    session.outputPending = 0;
  }
  if (buffered <= RESUME_BUFFER_MAX) return;

  // Over the cap. Whole blocks go first, until less than a block above the low
  // mark, so the next eviction is that far away. One block is always kept.
  const low = RESUME_BUFFER_MAX - RESUME_BUFFER_EVICTION;
  const blocks = session.outputBlocks;
  let kept = buffered;
  while (blocks.length > 1 && kept - blocks[0].length >= low) {
    kept -= blocks[0].length;
    blocks.shift();
  }
  // The head block now begins part way through a line. Start where the next
  // one begins, so a rejoin does not open on a fragment of a line or inside an
  // escape sequence. A lone low surrogate is never left at the head.
  const head = blocks[0];
  const from = Math.min(head.length, Math.max(0, kept - low));
  let cut = Math.min(head.length, lineStartAt(head, from));
  if (cut < head.length) {
    const code = head.charCodeAt(cut);
    if (code >= 0xDC00 && code <= 0xDFFF) cut += 1;
  }
  if (cut > 0) {
    blocks[0] = head.slice(cut);
    kept -= cut;
  }
  session.outputBuffered = kept;
  pruneResizeMarkers(session, session.outputChars - kept);
}

/** The retained output of `session` as one string: the tail of what it printed. */
function bufferedOutput(session) {
  const blocks = session.outputPieces.length
    ? session.outputBlocks.concat([session.outputPieces.join('')])
    : session.outputBlocks;
  return blocks.length === 1 ? blocks[0] : blocks.join('');
}

/**
 * `raw` without the side-effecting instructions (see SIDE_EFFECT_SEQUENCE) of
 * the part that was shown before. The rest is replayed as it was, so an
 * instruction in output nobody has seen yet still acts when it is first shown.
 * @param {Session} session
 * @param {string} raw  The retained output
 * @param {number} rawStart  Where `raw` begins, counted like `outputChars`
 * @returns {string}
 */
function withoutRepeatedEffects(session, raw, rawStart) {
  const shown = session.shownUpTo - rawStart;
  if (shown <= 0) return raw;
  return raw.replace(SIDE_EFFECT_SEQUENCE, (sequence, at) => (at < shown ? '' : sequence));
}

// ─── PTY helpers ────────────────────────────────────────────────────────────

/** @param {import('node-pty').IPty|undefined} ptyProcess @param {string} id */
function killPty(ptyProcess, id) {
  if (!ptyProcess || typeof ptyProcess.kill !== 'function') return;
  try { ptyProcess.kill('SIGTERM'); }
  catch (e) { warn(id, 'SIGTERM failed — already dead', { err: e.message }); return; }
  const timer = setTimeout(() => {
    try { if (ptyProcess && typeof ptyProcess.kill === 'function') ptyProcess.kill('SIGKILL'); }
    catch (_) {}
  }, KILL_GRACE_MS);
  if (typeof ptyProcess.once === 'function') ptyProcess.once('exit', () => clearTimeout(timer));
}

// ─── Session lifecycle ───────────────────────────────────────────────────────

/**
 * A viewer stopped looking at `session`. The shell is the person's, not the
 * window's: it keeps running with nobody attached until it is closed. Only
 * when a session has no viewer at all does the heartbeat stop.
 * @returns {boolean} true once no viewer is left
 */
function releaseSocket(session, ws) {
  if (!session.sockets) session.sockets = new Set(session.ws ? [session.ws] : []);
  session.sockets.delete(ws);
  if (session.sockets.size > 0) {
    // Other windows still hold this shell: hand ownership to one of them.
    if (session.ws === ws || !session.ws) {
      session.ws = [...session.sockets].find((socket) => socket.readyState === WebSocket.OPEN) || null;
    }
    return false;
  }
  session.ws = null;
  session.sessionActive = false;
  stopHeartbeat(session);
  return true;
}

/**
 * End a session for good: tell its viewers why, stop the shell, forget it,
 * and tell every other page the list changed. Safe to call more than once.
 * @param {Session} session
 * @param {'closed'|'exited'|'error'} reason  Who ended it: a person or agent,
 *   the shell itself, or a shell that would not start.
 */
function cleanupSession(session, reason = 'closed') {
  const { id, ptyProcess } = session;
  if (!activeSessions.has(id)) return;
  info(id, 'Cleaning up session', { reason });

  for (const socket of session.sockets || []) socket.voice = null;
  // Said before the socket closes, so a page can tell "this session was
  // ended" from "the connection dropped" and never reconnect into a new shell.
  // The list still includes this session; the page knows which one ended.
  sendToSession(session, { type: 'session-ended', sessionId: id, reason, ...sessionState() });

  stopHeartbeat(session);

  session.sessionActive = false;
  if (ptyProcess) { killPty(ptyProcess, id); session.ptyProcess = undefined; }
  for (const socket of session.sockets || []) {
    try { socket.close(1000, 'session ended'); } catch (_) { /* already gone */ }
  }
  if (session.sockets) session.sockets.clear();
  session.ws = null;
  activeSessions.delete(id);
  if (activeSessionId === id) {
    const next = mostRecentlyViewed(id);
    activeSessionId = next ? next.id : null;
  }
  info(id, 'Session cleaned up', { reason });
  if (session.listed) broadcastSessions();
}

/** @param {Session} session */
function startHeartbeat(session) {
  const { id } = session;
  // Replace any prior interval for this session.
  clearInterval(pingTimers.get(id));

  const t = setInterval(() => {
    const s = activeSessions.get(id);
    if (!s || !s.ws || s.ws.readyState !== WebSocket.OPEN) { clearInterval(t); pingTimers.delete(id); return; }
    try { s.ws.ping(); }
    catch (_) { clearInterval(t); return; }
    const po = setTimeout(() => {
      warn(id, 'Pong missed — closing stale session');
      if (s.ws) s.ws.terminate();
    }, PONG_TIMEOUT_MS);
    pongTimers.set(id, po);
  }, PING_INTERVAL_MS);
  pingTimers.set(id, t);
}

/** Stop the heartbeat ping interval for a session (used when detaching). */
function stopHeartbeat(session) {
  const { id } = session;
  clearInterval(pingTimers.get(id));  pingTimers.delete(id);
  clearTimeout(pongTimers.get(id));  pongTimers.delete(id);
}

// ─── PTY event wiring ──────────────────────────────────────────────────────

/**
 * Attach PTY data/exit/error handlers to a session. The data handler reads
 * `session.ws` dynamically so a re-attached WebSocket (resume) receives output
 * without rewiring.
 * @param {import('node-pty').IPty} ptyProcess
 * @param {Session} session
 */
function wirePtyToSession(ptyProcess, session) {
  const { id } = session;

  ptyProcess.onData((data) => {
    // Remember the width this output was actually produced at. A resize just
    // before a reload updates lastCols but not this marker.
    session.lastDataCols = session.lastCols;
    session.lastDataRows = session.lastRows;
    session.outputChars += data.length;
    // Always buffer so a subsequent resume can replay this output.
    bufferOutput(session, data);
    if (!session.sessionActive) return;
    if (sendToSession(session, { type: 'output', data })) {
      // Shown live, so whatever it instructs the page to do has been done.
      session.shownUpTo = session.outputChars;
    }
  });

  ptyProcess.once('exit', (code) => {
    if (session.processExited) return;
    session.processExited = true;

    const ranFor = session.startedAt ? Date.now() - session.startedAt : Infinity;
    session.rapidExits = ranFor < RAPID_EXIT_MS ? (session.rapidExits || 0) + 1 : 0;
    info(id, 'Shell exited', { code, ranForMs: ranFor, rapidExits: session.rapidExits });

    // If detached when the shell exits, there is nobody to receive a respawn —
    // tear the session down.
    if (!session.ws || session.ws.readyState !== WebSocket.OPEN) {
      cleanupSession(session, 'exited');
      return;
    }
    if (!session.sessionActive) { cleanupSession(session, 'exited'); return; }

    // Stop rather than loop. Say what happened and what to check.
    if (session.rapidExits >= MAX_RAPID_RESPAWNS) {
      wsError(session.ws, 'SHELL_WILL_NOT_START',
        'The shell exited immediately ' + session.rapidExits + ' times in a row, so it was '
        + 'not restarted again. Check $SHELL (currently ' + resolveShell()
        + ') and your shell profile.', id);
      cleanupSession(session, 'error');
      return;
    }

    try { session.ws.send(JSON.stringify({ type: 'shell-reset', code: code || 0 })); }
    catch (_) {}

    const delay = Math.min(RESPAWN_BASE_MS * Math.pow(2, session.rapidExits), RESPAWN_MAX_MS);
    setTimeout(() => {
      if (session.sessionActive && session.ws && session.ws.readyState === WebSocket.OPEN) {
        spawnShell(session, session.shellCwd);
      } else {
        cleanupSession(session, 'exited');
      }
    }, delay);
  });

  ptyProcess.on('error', (err) => {
    error(id, 'PTY error', { err: err.message || String(err) });
    if (session.ws) wsError(session.ws, 'PROCESS_ERROR', `Process error: ${err.message || String(err)}`, id);
    cleanupSession(session, 'error');
  });
}

// ─── Shell spawn helper ─────────────────────────────────────────────────────

/**
 * Spawn the user's default shell into the session and wire it up. The first
 * shell is what makes a session real: it is listed and named from then on.
 * @param {Session} session
 * @param {string} [cwd]
 * @returns {boolean} false when the shell could not be started
 */
function spawnShell(session, cwd) {
  const { id } = session;
  const cols = session.lastCols || 120;
  const rows = session.lastRows || 40;

  let workingDir = cwd || process.env.HOME || os.homedir();
  if (!fs.existsSync(workingDir)) workingDir = os.homedir();

  const ptyEnv = { ...process.env, TERM: 'xterm-256color' };
  const shell = resolveShell();

  session.shellCwd = workingDir;
  session.command = session.command || shell;

  let ptyProcess;
  try {
    ptyProcess = pty.spawn(shell, ['-l'], { name: 'xterm-256color', cols, rows, cwd: workingDir, env: ptyEnv });
  } catch (e) {
    error(id, 'shell spawn failed', { err: e.message });
    return false;
  }

  if (!session.listed) {
    session.listed = true;
    sessionCounter += 1;
    session.createdAt = Date.now();
    if (!session.name) session.name = `Shell ${sessionCounter}`;
  }

  session.ptyProcess = ptyProcess;
  session.processExited = false;
  session.startedAt = Date.now();
  session.resizeMarkers.push({ at: session.outputChars, cols, rows });
  activeSessions.set(id, session);
  wirePtyToSession(ptyProcess, session);

  // Deliver anything typed while this shell did not yet exist.
  if (session.pendingInput) {
    const queued = session.pendingInput;
    session.pendingInput = '';
    try { ptyProcess.write(queued); }
    catch (e) { error(id, 'pending input flush failed', { err: e.message }); }
  }
  return true;
}

// ─── Resume: re-attach a new WebSocket to an existing session ────────────────

/**
 * Re-attach `ws` onto an existing resumable session, replay buffered output,
 * and resume live delivery.
 *
 * Handlers are bound to the WebSocket once at connect time and read the active
 * session through `ws.__sessionRef` (a mutable property). On resume we simply
 * re-point that property at the target session — no second set of listeners is
 * registered, so there is no double-dispatch.
 * @param {Session} target
 * @param {import('ws').WebSocket} ws
 * @param {{ cols: number, rows: number }} dims
 * @param {Session} previous  What this socket was attached to: the throwaway
 *   record a connection starts as, or a real session it is being re-pointed
 *   away from (whose shell must keep running).
 */
function resumeSession(target, ws, dims, previous) {
  const { id } = target;
  // The recent output is replayed to this page and kept. The shell will be
  // rejoined again (a switch, a reload, a window opened anew) and must show the
  // same thing each time. It used to be handed over and cleared here, so the
  // second rejoin found nothing but what was printed since the first, which
  // read as "my session is gone".
  const raw = bufferedOutput(target);
  // The buffer was produced at the old PTY width. Replay it into an xterm set
  // to those dimensions, then fit the client to the new viewport. Replaying
  // old cursor-addressed output at a new width splits words and loses lines.
  const replayCols = target.lastDataCols || target.lastCols || dims.cols;
  const replayRows = target.lastDataRows || target.lastRows || dims.rows;
  // Same-width resume can replay colors and cursor addressing safely. A width
  // change cannot: xterm's reflow of old shell redraws splits command lines.
  // Use a control-code-free transcript of the final screen text instead.
  const transcript = target.widthChanged || replayCols !== dims.cols || replayRows !== dims.rows;

  // Retire what the socket was attached to. A placeholder is simply dropped;
  // a real session only loses this viewer and keeps its shell.
  if (previous.listed) {
    releaseSocket(previous, ws);
  } else {
    activeSessions.delete(previous.id);
    stopHeartbeat(previous);
  }

  // Adopt the new connection onto the target session.
  target.ws = ws;
  target.sessionActive = true;
  if (!target.sockets) target.sockets = new Set();
  target.sockets.add(ws);
  ws.__sessionRef = target; // re-point handlers at the resumed session

  // Restart heartbeat for the new socket.
  startHeartbeat(target);

  // Acknowledge resume with the dimensions the buffered output was rendered
  // at. The client resizes its xterm to these before writing any replay bytes
  // and waits for `replay-end` before fitting to the viewport.
  sendToSocket(ws, {
    type: 'ready',
    sessionId: id,
    command: target.command || resolveShell(),
    cwd: target.shellCwd,
    name: target.name,
    epoch: SESSION_EPOCH,
    resumed: true,
    transcript,
    cols: replayCols,
    rows: replayRows
  });

  if (raw) {
    // Markers count from the shell's first character; the retained output
    // begins this far in.
    const rawStart = target.outputChars - raw.length;
    let buf = raw;
    if (transcript) {
      let initial = { cols: replayCols };
      const segments = [];
      for (const marker of target.resizeMarkers) {
        if (marker.at <= rawStart) initial = marker;
        else if (marker.at < target.outputChars) {
          segments.push({ at: marker.at - rawStart, cols: marker.cols });
        }
      }
      segments.unshift({ at: 0, cols: initial.cols });
      buf = replayTranscript(raw, segments).replace(/\n/g, '\r\n');
    } else {
      // A transcript has no control codes. A raw replay keeps the colours and
      // cursor addressing, and with them any instruction to set the clipboard
      // or raise a notification, which must not act a second time.
      buf = withoutRepeatedEffects(target, raw, rawStart);
    }
    // Shown now, either way.
    target.shownUpTo = target.outputChars;
    // Send in chunks to avoid a single oversized WS frame.
    const CHUNK = 16 * 1024;
    for (let i = 0; i < buf.length; i += CHUNK) {
      let end = Math.min(i + CHUNK, buf.length);
      if (end < buf.length) {
        const last = buf.charCodeAt(end - 1);
        if (last >= 0xD800 && last <= 0xDBFF) end -= 1;
      }
      sendToSocket(ws, { type: 'output', data: buf.slice(i, end) });
      i = end - CHUNK;
    }
  }
  sendToSocket(ws, { type: 'replay-end' });

  // Only after the replay is on the wire do we resize the live PTY to the new
  // client viewport. New output is therefore produced at the new width while
  // the old buffer remains coherent at the old width.
  if (dims.cols !== target.lastCols || dims.rows !== target.lastRows) {
    target.widthChanged = true;
    target.resizeMarkers.push({ at: target.outputChars, cols: dims.cols, rows: dims.rows });
  }
  target.lastCols = dims.cols;
  target.lastRows = dims.rows;
  if (target.ptyProcess && !target.processExited) {
    try { target.ptyProcess.resize(dims.cols, dims.rows); }
    catch (e) { warn(id, 'resume resize failed', { err: e.message }); }
  }

  info(id, 'Session resumed', { replayChars: raw.length, transcript, replayCols, replayRows, cols: dims.cols, rows: dims.rows });
}

// ─── Speech-to-text helpers ─────────────────────────────────────────────────

function voiceError(ws, code, message) {
  sendToSocket(ws, { type: 'voice-error', code, message });
}

function extForMime(mimeType) {
  const mt = String(mimeType || '').toLowerCase();
  if (mt.includes('wav')) return 'wav';
  if (mt.includes('mp4') || mt.includes('aac') || mt.includes('m4a')) return 'm4a';
  if (mt.includes('ogg')) return 'ogg';
  return 'webm';
}

function defaultVoiceConfig() {
  return {
    command: process.env.TERMINALONE_STT_BIN || 'whisper',
    model: process.env.TERMINALONE_STT_MODEL || 'tiny.en',
    language: process.env.TERMINALONE_STT_LANGUAGE || 'en',
    args: VOICE_DEFAULT_ARGS
  };
}

function readVoiceConfig() {
  const config = defaultVoiceConfig();
  // Explicit deployment or test environment wins over the saved UI setting.
  if (process.env.TERMINALONE_STT_BIN || process.env.TERMINALONE_STT_MODEL || process.env.TERMINALONE_STT_LANGUAGE) {
    return config;
  }
  let raw;
  try { raw = fs.readFileSync(VOICE_CONFIG_PATH, 'utf8'); }
  catch (_) { return config; }
  let saved;
  try { saved = JSON.parse(raw); }
  catch (_) { return config; }
  if (!saved || typeof saved !== 'object') return config;
  for (const key of ['command', 'model', 'language', 'args']) {
    if (typeof saved[key] === 'string') config[key] = saved[key];
  }
  return config;
}

function validateVoiceConfig(input) {
  const source = input && typeof input === 'object' ? input : {};
  const command = typeof source.command === 'string' ? source.command.trim() : '';
  if (!command) return { ok: false, error: 'command must not be empty' };
  if (/[\u0000-\u001f\u007f]/.test(command)) return { ok: false, error: 'command must not contain NUL, newline, or control characters' };

  const model = typeof source.model === 'string' ? source.model.trim() : '';
  if (!model) return { ok: false, error: 'model must not be empty' };
  if (/[\u0000-\u001f\u007f]/.test(model)) return { ok: false, error: 'model must not contain NUL, newline, or control characters' };

  const language = typeof source.language === 'string' ? source.language.trim().toLowerCase() : '';
  if (!/^(?:[a-z]{2,3}|auto)$/.test(language)) return { ok: false, error: 'language must be a two- or three-letter code, or auto' };

  const args = typeof source.args === 'string' ? source.args.trim() : '';
  if (!args) return { ok: false, error: 'args must not be empty' };
  if (args.includes('\u0000')) return { ok: false, error: 'args must not contain NUL characters' };
  if (!args.includes('{audio}')) return { ok: false, error: 'args must contain {audio}' };
  const unknown = [...args.matchAll(/\{([^{}]*)\}/g)]
    .map((match) => match[1])
    .filter((name) => !VOICE_PLACEHOLDERS.has(name));
  if (unknown.length) return { ok: false, error: `unknown placeholder {${unknown[0]}}` };

  return { ok: true, value: { command, model, language, args } };
}

function writeVoiceConfig(config) {
  fs.mkdirSync(path.dirname(VOICE_CONFIG_PATH), { recursive: true, mode: 0o700 });
  const body = JSON.stringify({
    command: config.command,
    model: config.model,
    language: config.language,
    args: config.args
  }, null, 2) + '\n';
  fs.writeFileSync(VOICE_CONFIG_PATH, body, { mode: 0o600 });
  try { fs.chmodSync(VOICE_CONFIG_PATH, 0o600); } catch (_) {}
}

function resolveVoiceCommand(command) {
  if (typeof command !== 'string' || !command) return { commandFound: false, commandPath: null };
  if (command.includes('/')) {
    const candidate = path.isAbsolute(command) ? command : path.resolve(command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return { commandFound: true, commandPath: candidate };
    } catch (_) {
      return { commandFound: false, commandPath: null };
    }
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return { commandFound: true, commandPath: candidate };
    } catch (_) {}
  }
  return { commandFound: false, commandPath: null };
}

function voiceSettingsPayload() {
  const config = readVoiceConfig();
  return { ...config, resolved: resolveVoiceCommand(config.command) };
}

function buildVoiceArgs(config, values) {
  return config.args
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.replace(/\{(audio|model|language|dir|base|output)\}/g, (_, key) => values[key]));
}

function cleanupTempDir(dir) {
  if (!dir) return;
  const absolute = path.resolve(dir);
  const allowed = [path.resolve(VOICE_TMP_BASE), path.resolve(os.tmpdir())];
  if (!allowed.some((base) => absolute.startsWith(base + path.sep))) return;
  fs.rm(dir, { recursive: true, force: true }, () => {});
}

function transcriptFromSrt(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\d+$/.test(line) && !line.includes('-->'))
    .join('\n')
    .trim();
}

function readTranscriptText(tmpDir, base, cb) {
  const txtPath = path.join(tmpDir, `${base}.txt`);
  fs.readFile(txtPath, 'utf8', (err, text) => {
    if (!err) { cb(null, text); return; }
    if (err.code !== 'ENOENT') { cb(err); return; }
    fs.readFile(path.join(tmpDir, `${base}.srt`), 'utf8', (srtErr, srt) => {
      if (srtErr) { cb(srtErr); return; }
      cb(null, transcriptFromSrt(srt));
    });
  });
}

function transcribeAudioFile(session, ws, audioPath, tmpDir) {
  const checked = validateVoiceConfig(readVoiceConfig());
  if (!checked.ok) {
    warn(session.id, 'Voice settings are invalid', { error: checked.error });
    voiceError(ws, 'STT_FAILED', `Voice settings are invalid: ${checked.error}`);
    cleanupTempDir(tmpDir);
    return;
  }
  const config = checked.value;
  const base = path.basename(audioPath, path.extname(audioPath));
  const args = buildVoiceArgs(config, {
    audio: audioPath,
    model: config.model,
    language: config.language,
    dir: tmpDir,
    base,
    output: path.join(tmpDir, `${base}.txt`)
  });

  info(session.id, 'Starting local STT transcription', {
    command: config.command, model: config.model, language: config.language
  });
  const child = spawn(config.command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let settled = false;
  const timer = setTimeout(() => {
    settled = true;
    child.kill('SIGTERM');
    voiceError(ws, 'STT_TIMEOUT', 'Speech transcription timed out');
    cleanupTempDir(tmpDir);
  }, STT_TIMEOUT_MS);

  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    const code = err.code === 'ENOENT' ? 'STT_UNAVAILABLE' : 'STT_ERROR';
    voiceError(ws, code, err.code === 'ENOENT' ? 'Local whisper command not found' : err.message);
    cleanupTempDir(tmpDir);
  });
  child.on('exit', (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (code !== 0) {
      warn(session.id, 'Local STT failed', { code, stderr });
      voiceError(ws, 'STT_FAILED', 'Speech transcription failed');
      cleanupTempDir(tmpDir);
      return;
    }
    readTranscriptText(tmpDir, base, (readErr, text) => {
      cleanupTempDir(tmpDir);
      if (readErr) {
        voiceError(ws, 'STT_NO_TRANSCRIPT', 'Speech transcription produced no text');
        return;
      }
      const transcript = String(text || '').trim();
      if (!transcript) {
        voiceError(ws, 'STT_NO_TRANSCRIPT', 'Speech transcription produced no text');
        return;
      }
      sendToSocket(ws, { type: 'voice-transcript', text: transcript });
      info(session.id, 'Local STT transcript ready', { chars: transcript.length });
    });
  });
}

function finalizeVoice(session, ws) {
  const voice = ws.voice;
  ws.voice = null;
  if (!voice || !voice.chunks.length || voice.bytes <= 0) {
    voiceError(ws, 'VOICE_EMPTY', 'No voice audio was captured');
    return;
  }

  let tmpDir;
  try {
    fs.mkdirSync(VOICE_TMP_BASE, { recursive: true, mode: 0o700 });
    tmpDir = fs.mkdtempSync(path.join(VOICE_TMP_BASE, 'stt-'));
  } catch (err) {
    voiceError(ws, 'VOICE_WRITE_FAILED', 'Could not create a voice transcription folder');
    return;
  }
  const audioPath = path.join(tmpDir, `utterance.${extForMime(voice.mimeType)}`);
  fs.writeFile(audioPath, Buffer.concat(voice.chunks), (err) => {
    if (err) {
      voiceError(ws, 'VOICE_WRITE_FAILED', 'Could not save voice audio for transcription');
      cleanupTempDir(tmpDir);
      return;
    }
    transcribeAudioFile(session, ws, audioPath, tmpDir);
  });
}

// ─── Message dispatcher ─────────────────────────────────────────────────────

/** Answer a page command that carried a requestId, so it can show the outcome where it was asked. */
function commandResult(ws, data, outcome) {
  if (!data || data.requestId == null) return;
  const reply = { type: 'result', requestId: data.requestId, ok: outcome.ok };
  if (!outcome.ok) { reply.code = outcome.code; reply.error = outcome.error; }
  else if (outcome.name !== undefined) reply.name = outcome.name;
  sendToSocket(ws, reply);
}

/** @param {Session} session @param {import('ws').WebSocket} ws @param {object} data */
function handleMessage(session, ws, data) {
  if (!session.sessionActive && data.type !== 'resume' && data.type !== 'shell') return;
  // A superseded socket must not close, re-shell, or re-adopt the session out
  // from under the window that currently owns it.
  if (session.ws && session.ws !== ws && ['close', 'shell', 'resume'].includes(data.type)) return;

  switch (data.type) {
    case 'shell': {
      if (session.ptyProcess && !session.processExited) {
        try { session.ptyProcess.kill(); } catch (_) {}
      }
      const { cols, rows } = clampDims(data.cols, data.rows);
      session.lastCols = cols;
      session.lastRows = rows;
      // Enforce the concurrent-shell cap. Fresh spawns only — resume reuses an
      // existing session and is exempt. The current (placeholder) session has no
      // PTY yet and is excluded from the count.
      if (countRealShells(session.id) >= MAX_CONCURRENT_SESSIONS) {
        wsError(ws, 'SESSION_LIMIT', 'Maximum concurrent sessions reached', session.id);
        break;
      }
      if (!session.listed) session.createdBy = data.createdBy === 'agent' ? 'agent' : 'human';
      if (!spawnShell(session, data.cwd || process.env.HOME || os.homedir())) {
        wsError(ws, 'SHELL_SPAWN_FAILED', 'The shell could not be started.', session.id);
        break;
      }
      session.lastViewedAt = Date.now();
      activeSessionId = session.id;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'ready', sessionId: session.id, command: resolveShell(), cwd: session.shellCwd,
          name: session.name, epoch: SESSION_EPOCH
        }));
        sendSessionState(ws);
      }
      broadcastSessions(ws);
      break;
    }
    case 'resume': {
      // Look up the requested session and adopt it onto this connection.
      const targetId = String(data.sessionId || '');
      const target = activeSessions.get(targetId);
      if (target && target.listed) {
        resumeSession(target, ws, clampDims(data.cols, data.rows), session);
        target.lastViewedAt = Date.now();
        activeSessionId = target.id;
        sendSessionState(ws);
        broadcastSessions(ws);
      } else {
        info(session.id, 'Resume failed — target not resumable', { targetId });
        // The page decides what to do next from the real list, and says so.
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resume-failed', sessionId: targetId, reason: 'not-found', ...sessionState() }));
        }
      }
      break;
    }
    case 'sessions': {
      sendSessionState(ws);
      break;
    }
    case 'rename': {
      const target = data.sessionId ? activeSessions.get(String(data.sessionId)) : session;
      const refused = (code, error) => commandResult(ws, data, { ok: false, code, error });
      if (!target || !target.listed) { refused('SESSION_NOT_FOUND', 'That session is no longer available.'); break; }
      const checked = validSessionName(data.name);
      if (!checked.ok) { refused('INVALID_NAME', `That name cannot be used: ${checked.error}.`); break; }
      if (nameInUse(checked.value, target.id)) {
        refused('NAME_IN_USE', `Another session is already named “${checked.value}”.`);
        break;
      }
      target.name = checked.value;
      info(target.id, 'Session renamed', { name: target.name });
      commandResult(ws, data, { ok: true, name: target.name });
      broadcastSessions();
      break;
    }
    case 'input': {
      if (typeof data.data !== 'string') break;
      if (session.ptyProcess && !session.processExited) {
        try { session.ptyProcess.write(data.data); }
        catch (e) { wsError(ws, 'WRITE_FAILED', `Write failed: ${e.message}`, session.id); }
      } else {
        // No shell yet: keep the keys rather than throwing them away.
        const queued = (session.pendingInput || '') + data.data;
        session.pendingInput = queued.length > MAX_PENDING_INPUT
          ? queued.slice(-MAX_PENDING_INPUT)
          : queued;
      }
      break;
    }
    case 'voice-start': {
      // Capture and response ownership belong to this window, not the shared PTY.
      ws.voice = {
        chunks: [],
        bytes: 0,
        mimeType: typeof data.mimeType === 'string' ? data.mimeType.slice(0, 80) : '',
        startedAt: Date.now()
      };
      sendToSocket(ws, { type: 'voice-ready' });
      break;
    }
    case 'voice-chunk': {
      if (!ws.voice) {
        voiceError(ws, 'VOICE_NOT_STARTED', 'Voice input was not started');
        break;
      }
      if (typeof data.b64 !== 'string' || data.b64.length === 0) {
        voiceError(ws, 'VOICE_BAD_CHUNK', 'Voice chunk was empty or invalid');
        break;
      }
      let chunk;
      try { chunk = Buffer.from(data.b64, 'base64'); }
      catch (_) { chunk = Buffer.alloc(0); }
      if (!chunk.length) {
        voiceError(ws, 'VOICE_BAD_CHUNK', 'Voice chunk could not be decoded');
        break;
      }
      if (chunk.length > STT_MAX_CHUNK_BYTES) {
        ws.voice = null;
        voiceError(ws, 'VOICE_CHUNK_TOO_LARGE', 'Voice chunk exceeded the size limit');
        break;
      }
      if (ws.voice.bytes + chunk.length > STT_MAX_UTTERANCE_BYTES) {
        ws.voice = null;
        voiceError(ws, 'VOICE_TOO_LARGE', 'Voice utterance exceeded the size limit');
        break;
      }
      ws.voice.chunks.push(chunk);
      ws.voice.bytes += chunk.length;
      break;
    }
    case 'voice-end': {
      finalizeVoice(session, ws);
      break;
    }
    case 'resize': {
      const { cols, rows } = clampDims(data.cols, data.rows);
      if (cols !== session.lastCols || rows !== session.lastRows) {
        session.widthChanged = true;
        session.resizeMarkers.push({ at: session.outputChars, cols, rows });
      }
      session.lastCols = cols;
      session.lastRows = rows;
      if (session.ptyProcess && !session.processExited) {
        try { session.ptyProcess.resize(cols, rows); }
        catch (e) { wsError(ws, 'RESIZE_FAILED', `Resize failed: ${e.message}`, session.id); }
      }
      break;
    }
    case 'close': {
      // Explicit close → full teardown. With a sessionId it ends another
      // session this page is not viewing; without one it ends its own.
      const target = data.sessionId ? activeSessions.get(String(data.sessionId)) : session;
      if (!target || !target.listed) {
        commandResult(ws, data, { ok: false, code: 'SESSION_NOT_FOUND', error: 'That session is no longer available.' });
        break;
      }
      target.userClosed = true;
      commandResult(ws, data, { ok: true });
      cleanupSession(target, 'closed');
      break;
    }
    case 'ping': {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'pong', ts: data.ts }));
      }
      break;
    }
    case 'pong': {
      clearTimeout(pongTimers.get(session.id));
      pongTimers.delete(session.id);
      break;
    }
    default: wsError(ws, 'UNKNOWN_MESSAGE', `Unknown message type: ${data.type}`, session.id);
  }
}

// ─── WS event binding ───────────────────────────────────────────────────────

/**
 * Bind a freshly-connected WS onto a session. Handlers read the active session
 * through `ws.__sessionRef`, so a resume that re-points that property needs no
 * re-registration (and therefore cannot double-dispatch).
 * @param {import('ws').WebSocket} ws
 * @param {Session} session
 */
function bindWsToSession(ws, session) {
  ws.__sessionRef = session;

  const remoteAddr = ws._socket?.remoteAddress || null;
  info(session.id, 'WebSocket connected', { ip: remoteAddr });

  ws.on('message', (message) => {
    const s = ws.__sessionRef;
    if (!s) return;
    try { handleMessage(s, ws, JSON.parse(message)); }
    catch (err) { error(s.id, 'Failed to parse WS message', { err: err.message }); wsError(ws, 'PARSE_ERROR', 'Malformed JSON message', s.id); }
  });

  ws.on('pong', () => {
    const s = ws.__sessionRef;
    if (!s) return;
    clearTimeout(pongTimers.get(s.id));
    pongTimers.delete(s.id);
  });

  ws.on('close', (code, reason) => {
    ws.voice = null;
    const s = ws.__sessionRef;
    if (!s) return;
    info(s.id, 'WebSocket disconnected', { code, reason: reason?.toString?.() || '', userClosed: !!s.userClosed });

    // Explicit close already cleaned up the session; close any other windows
    // attached to it and retire the record.
    if (s.userClosed) {
      for (const socket of s.sockets || []) {
        if (socket !== ws) {
          try { socket.close(1000, 'session closed'); } catch (_) { /* already gone */ }
        }
      }
      if (s.sockets) s.sockets.clear();
      activeSessions.delete(s.id);
      return;
    }
    // Other windows still hold this shell: keep it live and hand ownership to
    // one of them. Closing one window must not detach the rest.
    if (!releaseSocket(s, ws)) return;
    if (s.ptyProcess && !s.processExited) {
      // The window went away, not the session. The shell keeps running, listed,
      // until it is closed or the app stops.
      info(s.id, 'Session detached; shell keeps running');
    } else {
      // No live shell to preserve — just drop the placeholder.
      activeSessions.delete(s.id);
      return;
    }
    if (s.listed) broadcastSessions();
  });

  ws.on('error', (err) => {
    const s = ws.__sessionRef;
    error(s ? s.id : null, 'WebSocket error', { err: err.message || String(err) });
    // An error does not necessarily kill the socket; mark inactive and let the
    // close handler decide grace vs cleanup. Never let a superseded socket
    // mark the live owner inactive.
    if (s && (!s.ws || s.ws === ws) && (!s.sockets || s.sockets.size <= 1)) s.sessionActive = false;
  });
}

// ─── Express app ────────────────────────────────────────────────────────────

const app = express();
app.use((req, res, next) => {
  if (!isTrustedRequest(req)) return res.status(403).json({ error: 'This address or request origin is not allowed. Use the local address or a configured authenticated HTTPS proxy.' });
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  next();
});

// Owner capability cookie. Terminal agents must never be able to bootstrap the
// human workspace just because they can reach loopback: an Authorization header
// is denied at the bootstrap routes, and a header-less local client has no
// capability at all. The cookie is minted only on a real page navigation and is
// HttpOnly + SameSite=Strict, so page scripts and cross-site requests cannot
// read or replay it.
const OWNER_COOKIE = 'townmouse_owner';
const OWNER_CAPABILITY = crypto.randomBytes(32).toString('hex');
app.use((req, res, next) => {
  const ownerPage = req.method === 'GET' &&
    (req.path === '/' || req.path === '/index.html' || req.path === '/panes' || req.path === '/panes.html');
  // A navigation is known by the one detail a browser sets on every request
  // and nothing else sends unless it sets it on purpose: Sec-Fetch-Mode.
  // A plain HTTP client that merely asks for the page with "Accept: text/html"
  // gets the page and no cookie. Sec-Fetch-Dest is deliberately not required:
  // a document opened through a service worker's fetch() arrives as a
  // navigation with dest "empty" (measured in Chrome on the terminal surface's
  // second load), and requiring "document" would lock the person out of it.
  const navigates = req.get('Sec-Fetch-Mode') === 'navigate';
  if (ownerPage && !req.get('Authorization') && navigates) {
    res.cookie(OWNER_COOKIE, OWNER_CAPABILITY, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      maxAge: 12 * 60 * 60 * 1000
    });
  }
  const cookies = String(req.headers.cookie || '').split(/;\s*/);
  req.isOwner = cookies.includes(`${OWNER_COOKIE}=${OWNER_CAPABILITY}`);
  next();
});

// Attachments must be mounted before the global JSON parser: JSON files are
// valid uploads and the raw parser, not express.json, must consume their body.
require('./attachments').installAttachments(app);
// Pane input/command bodies can be large pastes. 2 MB keeps a single request
// below the attachment limit while still bounding local API requests.
app.use(express.json({ limit: '2mb' }));
// Repair node-pty's spawn-helper mode before any pane can spawn. npm tarballs do
// not carry the executable bit, and npm 12 does not run dependency postinstalls,
// so this cannot be left to the install step.
const ptyHelpers = ensurePtyHelpers();
if (ptyHelpers.fixed.length) {
  info(null, 'Repaired node-pty spawn helper permissions', { dir: ptyHelpers.dir, files: ptyHelpers.fixed.length });
}

const browserWorkspace = require('./browser-workspace').installBrowserWorkspace(app);
const closeBrowsers = () => browserWorkspace.closeAll();

// workspace-panes loads node-pty at module load. If the native engine is
// missing, explain the actual fix instead of dying in a require stack.
let paneWorkspace;
try {
  paneWorkspace = require('./workspace-panes').installWorkspacePanes(app, browserWorkspace, { port: PORT });
} catch (error) {
  if (isTerminalEngineError(error)) {
    console.error(terminalEngineHelp(process.platform, error.message));
    process.exit(78);
  }
  throw error;
}

// App assets are served with no-store so the browser always runs the latest
// frontend (critical during input/dictation iteration — a cached input-guard.mjs
// silently reproduces already-fixed echo bugs).
app.get('/panes', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'panes.html')));
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store'),
}));
// Resolve dependency assets through Node's lookup paths: a hoisted `npm install`
// has no package-local node_modules, and the terminal page would 404 its engine.
// This replaces the old blanket static mount, which both missed hoisted installs
// and served every file under node_modules.
installStaticDependencies(app);

app.get('/health', (req, res) => {
  // `browser.engine` is reported without launching it: an install with no
  // Chromium is healthy for terminal work and should say why browser panes
  // cannot start instead of failing later with a stack trace.
  let browser = { engine: 'unknown' };
  try { browser = browserWorkspace.engineStatus(); } catch (_) { /* reported as unknown */ }
  // The shells a person can see in the row, not the short-lived record every
  // connection starts as.
  res.json({ status: 'ok', version: APP_VERSION, sessions: listedSessions().length, browser });
});
app.get('/api/voice/settings', (req, res) => {
  res.json(voiceSettingsPayload());
});
app.put('/api/voice/settings', (req, res) => {
  const checked = validateVoiceConfig(req.body || {});
  if (!checked.ok) { res.status(400).json({ error: checked.error }); return; }
  try {
    writeVoiceConfig(checked.value);
  } catch (err) {
    error(null, 'Could not save voice settings', { err: err.message });
    res.status(500).json({ error: `Could not save voice settings: ${err.message}` });
    return;
  }
  res.json({ ...checked.value, resolved: resolveVoiceCommand(checked.value.command) });
});
// ── Shell sessions for agents ────────────────────────────────────────────────
// Same token, caller and error shapes as /api/panes. `auth` has already read
// who is asking from the key: 'owner' is the person's page with its own key,
// 'agent' is anything holding the workspace token. The person's page drives
// the same actions over its own WebSocket; this is the agent's door.
const sessionAuth = paneWorkspace.auth;
const sessionRoute = paneWorkspace.route;
// The owner is the owner's page; anything else is an agent.
const sessionViewer = (req) => (req.caller === 'owner' ? 'owner' : 'agent');
const refuse = (status, code, message, extra = {}) => {
  throw Object.assign(new Error(message), { status, body: { error: message, code, ...extra } });
};
function liveSession(id) {
  const session = activeSessions.get(String(id || ''));
  if (!session || !session.listed) refuse(404, 'SESSION_NOT_FOUND', 'Session not found.');
  return session;
}
// A shell belongs to whoever started it, as a pane does. Renaming, showing
// and ending a shell the owner started are the owner's alone, whatever an
// agent has been given; on a shell an agent started, any agent may.
function requireSessionOwner(session, caller, verb) {
  if (caller === 'owner' || session.createdBy === 'agent') return;
  refuse(403, 'OWNER_ONLY', `The owner started this shell, so only the owner can ${verb} it.`);
}
function checkedName(value, exceptId) {
  const checked = validSessionName(value);
  if (!checked.ok) refuse(400, 'INVALID_NAME', `name cannot be used: ${checked.error}.`);
  if (nameInUse(checked.value, exceptId)) {
    refuse(409, 'NAME_IN_USE', `Another session is already named “${checked.value}”.`);
  }
  return checked.value;
}

// The shells that exist right now, in row order, as the caller may see them.
app.get('/api/sessions', sessionAuth, sessionRoute(async (req, res) => {
  res.json(sessionState(sessionViewer(req)));
}));

// Start a shell nobody is viewing yet. It appears in the person's row and
// does not change which shell the person is looking at, unless `activate` is
// asked for.
app.post('/api/sessions', sessionAuth, sessionRoute(async (req, res) => {
  const body = req.body || {};
  // The key that asks decides whose shell it is. createdBy in the body is
  // ignored, as it is for panes: it was how a client described itself, and
  // trusting it let an agent label a shell as the owner's.
  const createdBy = sessionViewer(req) === 'owner' ? 'human' : 'agent';
  if (countRealShells() >= MAX_CONCURRENT_SESSIONS) {
    // An agent that holds no shell it may close cannot make room itself, and
    // must be told why rather than be sent looking for something to close.
    if (createdBy === 'agent' && !listedSessions().some((s) => s.createdBy === 'agent')) {
      const ownerStarted = listedSessions().length;
      refuse(409, 'SESSION_LIMIT',
        `All ${MAX_CONCURRENT_SESSIONS} sessions are in use and the owner started all ${ownerStarted} of them, so there is none an agent may close. Ask the owner to close one.`,
        { max: MAX_CONCURRENT_SESSIONS, ownerStarted });
    }
    refuse(409, 'SESSION_LIMIT', 'Close a session before opening another.', { max: MAX_CONCURRENT_SESSIONS });
  }
  const name = body.name === undefined || body.name === null || body.name === '' ? '' : checkedName(body.name);
  let cwd;
  if (body.cwd !== undefined && body.cwd !== null && body.cwd !== '') {
    cwd = String(body.cwd);
    let stat = null;
    try { stat = fs.statSync(cwd); } catch (_) { /* refused below */ }
    if (!stat || !stat.isDirectory()) refuse(400, 'INVALID_CWD', 'cwd must be an existing directory.');
  }
  const session = createSession({
    cwd, name,
    createdBy,
    activate: body.activate === true
  });
  res.json(serializeSession(session));
}));

// Give a shell a name the person can read. Names are unique.
app.patch('/api/sessions/:id', sessionAuth, sessionRoute(async (req, res) => {
  const session = liveSession(req.params.id);
  requireSessionOwner(session, req.caller, 'rename');
  session.name = checkedName((req.body || {}).name, session.id);
  info(session.id, 'Session renamed', { name: session.name, by: sessionViewer(req) });
  broadcastSessions();
  res.json(serializeSession(session));
}));

// The one action that moves the person's view: every open terminal page shows
// this shell. An agent uses it only when the person asked to see that shell.
app.post('/api/sessions/:id/activate', sessionAuth, sessionRoute(async (req, res) => {
  const session = liveSession(req.params.id);
  requireSessionOwner(session, req.caller, 'show');
  activateSession(session);
  const windows = broadcastSessions();
  info(session.id, 'Session activated', { by: sessionViewer(req), windows });
  res.json({ activated: windows > 0, windows, session: serializeSession(session) });
}));

// End a shell and its shell process. A page that was viewing it moves to
// another one. It cannot be taken back.
app.delete('/api/sessions/:id', sessionAuth, sessionRoute(async (req, res) => {
  const session = liveSession(req.params.id);
  requireSessionOwner(session, req.caller, 'close');
  session.userClosed = true;
  cleanupSession(session, 'closed');
  res.json({ closed: true, ...sessionState(sessionViewer(req)) });
}));

// ─── HTTP + WebSocket server ────────────────────────────────────────────────

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, verifyClient: ({ req }) => isTrustedRequest(req) });

wss.on('connection', (ws) => {
  // Each connection starts as a fresh placeholder session. It becomes "real"
  // when the client sends `shell`, or it adopts an existing session via `resume`.
  const session = newSessionRecord(ws);
  session.startedAt = Date.now();
  activeSessions.set(session.id, session);

  bindWsToSession(ws, session);
  startHeartbeat(session);
});

// ─── Graceful shutdown ─────────────────────────────────────────────────────

/** @param {string} signal */
async function shutdown(signal, exitCode = 0) {
  info(null, `Received ${signal}, starting graceful shutdown`, { activeSessions: activeSessions.size });
  server.close();
  await paneWorkspace.closeAll().catch(err => error(null, 'Pane shutdown failed', {err:err.message}));
  await closeBrowsers().catch(err => error(null, 'Browser shutdown failed', {err:err.message}));
  const promises = Array.from(activeSessions.values()).map((s) => {
    // A stopped app ends every shell; none of them survives the process.
    if (s.ptyProcess) killPty(s.ptyProcess, s.id);
    activeSessions.delete(s.id);
    return new Promise((r) => setTimeout(r, KILL_GRACE_MS + 100));
  });
  await Promise.race([Promise.all(promises), new Promise((r) => setTimeout(r, 5_000))]);
  info(null, 'Shutdown complete', { activeSessions: activeSessions.size });
  process.exit(exitCode);
}

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
  error(null, 'Unhandled promise rejection', { err: message });
});

process.on('uncaughtException', (err) => {
  error(null, 'Uncaught exception — shutting down', { err: err?.stack || String(err) });
  const force = setTimeout(() => process.exit(1), 6000);
  force.unref?.();
  shutdown('uncaughtException', 1).catch(() => process.exit(1));
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  info(null, `Townmouse running at http://localhost:${PORT}`, { maxSessions: MAX_CONCURRENT_SESSIONS });
});
