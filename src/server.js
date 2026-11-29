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

// Resume: when a WS drops unexpectedly, keep the PTY alive this long so the
// client can reconnect to the same session. Output produced while detached
// (and while attached) is buffered in a ring and replayed on resume.
const RESUME_GRACE_MS = 5 * 60 * 1000;

// A shell that cannot start exits immediately. Respawning it without a limit
// produced roughly 26 respawns per second, indefinitely, and looked like a
// frozen terminal. Count rapid exits, back off, then stop and explain.
const RAPID_EXIT_MS = 1500;
const MAX_RAPID_RESPAWNS = 5;
const RESPAWN_BASE_MS = 100;
const RESPAWN_MAX_MS = 5000;
const RESUME_BUFFER_MAX = 512 * 1024;

// ─── In-memory state ──────────────────────────────────────────────────────────

/** @type {Map<string, Session>} */
const activeSessions = new Map();

/** @type {Map<string, NodeJS.Timeout>} */
const pingTimers = new Map();

/** @type {Map<string, NodeJS.Timeout>} */
const pongTimers = new Map();

/** @type {Map<string, NodeJS.Timeout>} */
const graceTimers = new Map();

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

/** Append PTY output to the session ring, evicting from the head when capped. */
function bufferOutput(session, data) {
  session.outputBuffer += data;
  if (session.outputBuffer.length > RESUME_BUFFER_MAX) {
    // Keep only the tail beyond the cap so the most recent output survives.
    const over = session.outputBuffer.length - RESUME_BUFFER_MAX;
    session.outputBuffer = session.outputBuffer.slice(over);
  }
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

/** Clear the resume grace timer for a session, if any. */
function clearGraceTimer(session) {
  const gt = graceTimers.get(session.id);
  if (gt) { clearTimeout(gt); graceTimers.delete(session.id); }
}

function cleanupSession(session) {
  const { id, ptyProcess } = session;
  info(id, 'Cleaning up session');

  for (const socket of session.sockets || []) socket.voice = null;
  clearGraceTimer(session);

  const pt = pingTimers.get(id);
  clearInterval(pt);
  pingTimers.delete(id);
  const po = pongTimers.get(id);
  clearTimeout(po);
  pongTimers.delete(id);

  if (ptyProcess) { killPty(ptyProcess, id); session.ptyProcess = undefined; }
  for (const socket of session.sockets || []) {
    try { socket.close(1000, 'session ended'); } catch (_) { /* already gone */ }
  }
  if (session.sockets) session.sockets.clear();
  activeSessions.delete(id);
  info(id, 'Session cleaned up');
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
    sendToSession(session, { type: 'output', data });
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
      cleanupSession(session);
      return;
    }
    if (!session.sessionActive) { cleanupSession(session); return; }

    // Stop rather than loop. Say what happened and what to check.
    if (session.rapidExits >= MAX_RAPID_RESPAWNS) {
      wsError(session.ws, 'SHELL_WILL_NOT_START',
        'The shell exited immediately ' + session.rapidExits + ' times in a row, so it was '
        + 'not restarted again. Check $SHELL (currently ' + resolveShell()
        + ') and your shell profile.', id);
      cleanupSession(session);
      return;
    }

    try { session.ws.send(JSON.stringify({ type: 'shell-reset', code: code || 0 })); }
    catch (_) {}

    const delay = Math.min(RESPAWN_BASE_MS * Math.pow(2, session.rapidExits), RESPAWN_MAX_MS);
    setTimeout(() => {
      if (session.sessionActive && session.ws && session.ws.readyState === WebSocket.OPEN) {
        spawnShell(session, session.shellCwd);
      } else {
        cleanupSession(session);
      }
    }, delay);
  });

  ptyProcess.on('error', (err) => {
    error(id, 'PTY error', { err: err.message || String(err) });
    if (session.ws) wsError(session.ws, 'PROCESS_ERROR', `Process error: ${err.message || String(err)}`, id);
    cleanupSession(session);
  });
}

// ─── Shell spawn helper ─────────────────────────────────────────────────────

/**
 * Spawn the user's default shell into the session and wire it up.
 * @param {Session} session
 * @param {string} [cwd]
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

  let ptyProcess;
  try {
    ptyProcess = pty.spawn(shell, ['-l'], { name: 'xterm-256color', cols, rows, cwd: workingDir, env: ptyEnv });
  } catch (e) {
    error(id, 'shell spawn failed', { err: e.message });
    return;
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
 * @param {Session} placeholder  The throwaway connection session to retire.
 */
function resumeSession(target, ws, dims, placeholder) {
  const { id } = target;
  const bufferedBytes = target.outputBuffer ? target.outputBuffer.length : 0;
  // The buffer was produced at the old PTY width. Replay it into an xterm set
  // to those dimensions, then fit the client to the new viewport. Replaying
  // old cursor-addressed output at a new width splits words and loses lines.
  const replayCols = target.lastDataCols || target.lastCols || dims.cols;
  const replayRows = target.lastDataRows || target.lastRows || dims.rows;
  // Same-width resume can replay colors and cursor addressing safely. A width
  // change cannot: xterm's reflow of old shell redraws splits command lines.
  // Use a control-code-free transcript of the final screen text instead.
  const transcript = target.widthChanged || replayCols !== dims.cols || replayRows !== dims.rows;

  // Retire the placeholder connection session (the one created at connect).
  activeSessions.delete(placeholder.id);
  stopHeartbeat(placeholder);

  // Adopt the new connection onto the target session.
  target.ws = ws;
  target.sessionActive = true;
  if (!target.sockets) target.sockets = new Set();
  target.sockets.add(ws);
  ws.__sessionRef = target; // re-point handlers at the resumed session

  // Cancel the resume grace countdown — we're live again.
  clearGraceTimer(target);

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
    resumed: true,
    transcript,
    cols: replayCols,
    rows: replayRows
  });

  if (target.outputBuffer) {
    const raw = target.outputBuffer;
    target.outputBuffer = '';
    let buf = raw;
    if (transcript) {
      const rawStart = Math.max(0, target.outputChars - raw.length);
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
    }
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

  info(id, 'Session resumed', { bufferedBytes, replayCols, replayRows, cols: dims.cols, rows: dims.rows });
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
      spawnShell(session, data.cwd || process.env.HOME || os.homedir());
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ready', sessionId: session.id, command: resolveShell(), cwd: session.shellCwd }));
      }
      break;
    }
    case 'resume': {
      // Look up the requested session and adopt it onto this connection.
      const targetId = String(data.sessionId || '');
      const target = activeSessions.get(targetId);
      if (target && target.ptyProcess && !target.processExited) {
        resumeSession(target, ws, clampDims(data.cols, data.rows), session);
      } else {
        info(session.id, 'Resume failed — target not resumable', { targetId });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resume-failed', sessionId: targetId, reason: 'not-found' }));
        }
      }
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
      // Explicit user-initiated close → full teardown of this session.
      session.userClosed = true;
      if (session.ptyProcess && !session.processExited) cleanupSession(session);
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
    if (!s.sockets) s.sockets = new Set(s.ws ? [s.ws] : []);
    s.sockets.delete(ws);
    // Other windows still hold this shell: keep it live and hand ownership to
    // one of them. Closing one window must not detach the rest.
    if (s.sockets.size > 0) {
      if (s.ws === ws || !s.ws) {
        s.ws = [...s.sockets].find((socket) => socket.readyState === WebSocket.OPEN) || null;
      }
      return;
    }
    // A socket that was superseded by a newer resume must not detach the new
    // window or start a grace timer underneath it.
    if (s.ws && s.ws !== ws) return;
    // Unexpected drop: keep the PTY alive and start the resume grace window.
    if (s.ptyProcess && !s.processExited) {
      s.ws = null;
      s.sessionActive = false;
      stopHeartbeat(s);
      if (!graceTimers.has(s.id)) {
        info(s.id, 'Session entering resume grace', { graceMs: RESUME_GRACE_MS });
        const gt = setTimeout(() => {
          warn(s.id, 'Resume grace expired — cleaning up detached session');
          cleanupSession(s);
        }, RESUME_GRACE_MS);
        graceTimers.set(s.id, gt);
      }
    } else {
      // No live PTY to preserve — just drop the placeholder.
      activeSessions.delete(s.id);
    }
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
  res.json({ status: 'ok', version: APP_VERSION, sessions: activeSessions.size, browser });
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
app.get('/admin/sessions', (req, res) => {
  const sessions = Array.from(activeSessions.values()).map((s) => {
    const resumable = !s.ws && !!s.ptyProcess && !s.processExited && graceTimers.has(s.id);
    return {
      id: s.id, command: s.command || resolveShell(),
      startedAt: s.startedAt || null, durationMs: s.startedAt ? Date.now() - s.startedAt : null,
      processExited: s.processExited,
      attached: !!s.ws,
      resumable,
      bufferedBytes: s.outputBuffer ? s.outputBuffer.length : 0
    };
  });
  const resumableCount = sessions.filter((s) => s.resumable).length;
  res.json({ active: activeSessions.size, max: MAX_CONCURRENT_SESSIONS, resumableCount, sessions });
});
app.post('/admin/sessions/:id/kill', (req, res) => {
  const s = activeSessions.get(req.params.id);
  if (!s) { res.status(404).json({ error: 'Session not found' }); return; }
  cleanupSession(s);
  res.json({ ok: true, id: req.params.id });
});

// ─── HTTP + WebSocket server ────────────────────────────────────────────────

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, verifyClient: ({ req }) => isTrustedRequest(req) });

wss.on('connection', (ws) => {
  // Each connection starts as a fresh placeholder session. It becomes "real"
  // when the client sends `shell`, or it adopts an existing session via `resume`.
  const sessionId = uuidv4();
  /** @type {Session} */
  const session = {
    id: sessionId,
    command: null,
    ptyProcess: undefined,
    sessionActive: true,
    processExited: false,
    ws,
    startedAt: Date.now(),
    outputBuffer: '',
    lastCols: 120,
    lastRows: 40,
    lastDataCols: null,
    lastDataRows: null,
    widthChanged: false,
    outputChars: 0,
    resizeMarkers: [],
    sockets: new Set([ws]),
    userClosed: false
  };
  activeSessions.set(sessionId, session);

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
    clearGraceTimer(s);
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
