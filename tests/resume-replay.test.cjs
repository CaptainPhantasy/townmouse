'use strict';

/*
 * A shell shows its recent output every time it is rejoined.
 *
 * The output a shell printed used to be handed to the first page that rejoined
 * it and then dropped, so the second rejoin (a switch back, a reload, a window
 * opened anew) showed a bare prompt. To a person that reads as "my session is
 * gone". The server now keeps each shell's recent output, bounded, so every
 * rejoin replays it: the same text, once, in order, at whatever width.
 *
 * A replay is old output shown again, and two things in old output must not
 * happen twice. The page has to be told when the replay is fully on screen
 * before it fits the terminal; until 2026-11-29 the terminal's write had been
 * replaced in a way that lost that word, so after any rejoin that replayed
 * something, nothing the shell printed next was shown. And output can ask the
 * terminal a question or tell it to set the clipboard: answered or obeyed
 * again at each rejoin, the answer was typed into the shell and the clipboard
 * was overwritten with something old.
 *
 * The server uses /bin/bash so a login shell starts without a profile.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.RESUME_REPLAY_PORT || 11413);
const BASE = `http://127.0.0.1:${PORT}`;
// The server keeps at most this many characters of a shell's output.
const RESUME_BUFFER_MAX = 512 * 1024;
const MARK_A = 'RRMARK-A1';
const MARK_B = 'RRMARK-B1';
const LINES = 200;
const FLOOD_LINES = 110000;
const FLOOD_END = 'END-OF-FLOOD';
// "set the clipboard to REPLAY-ONCE", as a shell prints it: base64 after OSC 52.
const CLIP_CODE = 'UkVQTEFZLU9OQ0U=';
const CLIP_TEXT = 'REPLAY-ONCE';
const DESKTOP = { width: 1440, height: 900, deviceScaleFactor: 1 };
const PHONE = { width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true };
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

async function until(predicate, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(message);
    await wait(50);
  }
}

// ── Text of the terminal ────────────────────────────────────────────────────

const count = (text, needle) => text.split(needle).length - 1;

// The typed command sits on one row and its output on the next. A replay that
// was torn by a change of width splits the command or loses the row.
function intact(text, marker) {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.endsWith(`echo ${marker}`));
  return at >= 0 && lines[at + 1] === marker;
}

// "line 1" to "line N", each its own row, in order and once each.
function linesInOrder(text, total) {
  const found = [...text.matchAll(/^line (\d+)$/gm)].map((match) => Number(match[1]));
  assert.deepStrictEqual(found, Array.from({ length: total }, (_, index) => index + 1),
    `the ${total} lines should each be there once, in order; found ${found.length} from ${found[0]} to ${found[found.length - 1]}`);
}

// What the shell showed, said in full: both markers, the numbered lines and the
// end of the flood, each once where they were typed or printed.
function sameScreen(text, label) {
  assert.strictEqual(count(text, MARK_A), 2, `${label}: the first marker is typed once and printed once (${count(text, MARK_A)})\n${text.slice(-600)}`);
  assert.ok(intact(text, MARK_A), `${label}: the first command and its output are on their own rows\n${text.slice(-600)}`);
  linesInOrder(text, LINES);
  assert.strictEqual(count(text, FLOOD_END), 2, `${label}: the end of the flood is typed once and printed once (${count(text, FLOOD_END)})`);
}

// ── Raw sockets ─────────────────────────────────────────────────────────────

function openSocket() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}`);
    socket.messages = [];
    socket.on('message', (raw) => {
      try { socket.messages.push(JSON.parse(raw.toString())); } catch (_) { /* ignore */ }
    });
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

const messageAt = (socket, type, from = 0) => {
  const index = socket.messages.findIndex((message, at) => at >= from && message.type === type);
  return index < 0 ? undefined : index;
};

// ── Page helpers ────────────────────────────────────────────────────────────

const chips = (page) => page.evaluate(() => [...document.querySelectorAll('.t1session-chip')].map((chip) => ({
  id: chip.dataset.sessionId,
  selected: chip.querySelector('.t1session-tab').getAttribute('aria-pressed')
})));
const shown = (page) => page.evaluate(() => ({
  session: document.querySelector('#sessionInfo').dataset.sessionId || '',
  resumed: window.__terminalOne.sessionView().resumed,
  dims: window.__terminalOne.dimensions(),
  text: window.__terminalOne.text(),
  // The server's replay for the resume that brought this screen back.
  replay: window.__resumeLog.at(-1) || null
}));
const waitConnected = (page) => page.waitForFunction(() => document.querySelector('#status').classList.contains('connected'), { timeout: 20000 });
const waitSelected = (page, id) => page.waitForFunction((sessionId) => {
  const chip = document.querySelector(`.t1session-chip[data-session-id="${sessionId}"] .t1session-tab`);
  return chip && chip.getAttribute('aria-pressed') === 'true' && document.querySelector('#status').classList.contains('connected');
}, { timeout: 20000 }, id);
const clickChip = async (page, id) => {
  await page.click(`.t1session-chip[data-session-id="${id}"] .t1session-tab`);
  await waitSelected(page, id);
};
const type = async (page, line) => {
  await page.click('#terminal');
  await page.keyboard.type(line);
  await page.keyboard.press('Enter');
};

async function ready(page) {
  await page.waitForFunction('window.__terminalOne && window.__terminalOne.dimensions() && window.__workspace?.ready', { timeout: 30000 });
  await waitConnected(page);
}

// The page fits its terminal again once its web font has arrived, which can
// change the rows a moment after the page looks ready. Wait for that.
async function settled(page) {
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await wait(400);
}

// A resumed page says so, the replay reached its end marker, and the terminal
// was fitted to this viewport only after that.
function resumedCleanly(state, label) {
  assert.strictEqual(state.resumed, true, `${label}: the page says the shell was resumed`);
  assert.ok(state.replay, `${label}: the server answered the resume`);
  assert.strictEqual(state.replay.replayEnd, true, `${label}: replay-end arrived after the replay`);
}

// Records what the server sends for each resume of the terminal's socket (the
// replay's size and whether its end marker came), what the page sends to the
// shell, and what it writes to the clipboard. Only the test's page sees this.
async function installResumeLog(page) {
  await page.evaluateOnNewDocument(() => {
    const log = [];
    window.__resumeLog = log;
    window.__sent = [];
    window.__clip = [];
    // The clipboard itself cannot be read back here; record what is written.
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (text) => { window.__clip.push(String(text)); return Promise.resolve(); } }
    });
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try {
        const message = JSON.parse(data);
        if (message && message.type === 'input') window.__sent.push(String(message.data));
      } catch (_) { /* not JSON */ }
      return send.call(this, data);
    };
    const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
    Object.defineProperty(WebSocket.prototype, 'onmessage', {
      configurable: true,
      get() { return descriptor.get.call(this); },
      set(handler) {
        const wrapped = typeof handler === 'function' ? function (event) {
          let message = null;
          try { message = JSON.parse(event.data); } catch (_) { /* not JSON */ }
          const last = log[log.length - 1];
          if (message && message.type === 'ready' && message.resumed) {
            log.push({ transcript: Boolean(message.transcript), replayChars: 0, replayEnd: false });
          } else if (message && message.type === 'output' && last && !last.replayEnd) {
            last.replayChars += message.data.length;
          } else if (message && message.type === 'replay-end' && last && !last.replayEnd) {
            last.replayEnd = true;
          }
          return handler.call(this, event);
        } : handler;
        descriptor.set.call(this, wrapped);
      }
    });
  });
}

(async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-resume-replay-'));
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

  let browser = null;
  const pageErrors = [];
  const openPage = async (viewport) => {
    const page = await browser.newPage();
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await installResumeLog(page);
    await page.setViewport(viewport);
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    return page;
  };

  try {
    await start();
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    let page = await openPage(DESKTOP);
    const a = (await shown(page)).session;
    let b = '';

    const first = await check('what a shell showed is there after switching away and back, and after a reload, once', async () => {
      await type(page, `echo ${MARK_A}`);
      await page.waitForFunction((marker) => window.__terminalOne.text().includes(marker), { timeout: 10000 }, MARK_A);
      const before = await shown(page);
      assert.strictEqual(count(before.text, MARK_A), 2, 'typed once, printed once');
      assert.ok(intact(before.text, MARK_A), 'the command and its output are on their own rows');

      await page.click('.t1session-new');
      await waitConnected(page);
      await page.waitForFunction((countNeeded) => document.querySelectorAll('.t1session-chip').length === countNeeded, { timeout: 20000 }, 2);
      b = (await shown(page)).session;
      assert.ok(b && b !== a, 'the + started another shell');

      await clickChip(page, a);
      let state = await shown(page);
      assert.strictEqual(state.session, a, 'the chip went back to the same shell');
      assert.strictEqual(count(state.text, MARK_A), 2, `after switching back the marker is typed once and printed once (${count(state.text, MARK_A)})`);
      assert.ok(intact(state.text, MARK_A), 'after switching back the command and its output are on their own rows');
      resumedCleanly(state, 'switching back');
      assert.ok(state.replay.replayChars > 0, 'the server replayed the shell\'s output');

      // The size of a settled, fitted terminal on this viewport. (Right after a
      // load the web font may not have arrived yet and the rows differ.)
      await settled(page);
      const settledDims = (await shown(page)).dims;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(page);
      await page.waitForFunction((marker) => window.__terminalOne.text().includes(marker), { timeout: 20000 }, MARK_A);
      state = await shown(page);
      assert.strictEqual(state.session, a, 'a reload lands on the same shell');
      assert.strictEqual(count(state.text, MARK_A), 2, `after a reload the marker is typed once and printed once (${count(state.text, MARK_A)})`);
      assert.ok(intact(state.text, MARK_A), 'after a reload the command and its output are on their own rows');
      resumedCleanly(state, 'a reload');
      await settled(page);
      assert.deepStrictEqual((await shown(page)).dims, settledDims, 'the terminal is fitted to this viewport again after the replay');
    });
    if (!first) throw lastError;

    await check('the same after switching back and forth several times, with nothing added', async () => {
      await clickChip(page, b);
      await type(page, `echo ${MARK_B}`);
      await page.waitForFunction((marker) => window.__terminalOne.text().includes(marker), { timeout: 10000 }, MARK_B);
      const sizes = { a: [], b: [] };
      for (let round = 0; round < 4; round += 1) {
        await clickChip(page, a);
        let state = await shown(page);
        assert.strictEqual(count(state.text, MARK_A), 2, `round ${round + 1}, shell A: its marker once typed and once printed (${count(state.text, MARK_A)})`);
        assert.strictEqual(count(state.text, MARK_B), 0, `round ${round + 1}, shell A: the other shell's output is not here`);
        resumedCleanly(state, `round ${round + 1}, shell A`);
        sizes.a.push(state.replay.replayChars);

        await clickChip(page, b);
        state = await shown(page);
        assert.strictEqual(count(state.text, MARK_B), 2, `round ${round + 1}, shell B: its marker once typed and once printed (${count(state.text, MARK_B)})`);
        assert.strictEqual(count(state.text, MARK_A), 0, `round ${round + 1}, shell B: the other shell's output is not here`);
        resumedCleanly(state, `round ${round + 1}, shell B`);
        sizes.b.push(state.replay.replayChars);
      }
      // Nothing is pasted on top of what is already kept: each replay of a
      // shell that printed nothing new is the same size as the one before.
      assert.ok(sizes.a.every((size) => size === sizes.a[0]), `shell A's replay does not grow: ${sizes.a.join(', ')}`);
      assert.ok(sizes.b.every((size) => size === sizes.b[0]), `shell B's replay does not grow: ${sizes.b.join(', ')}`);
      console.log(`  replay sizes: A ${sizes.a[0]} chars, B ${sizes.b[0]} chars, unchanged over 4 rounds`);
    });

    await check('output printed while nobody was watching is there on rejoin, in order, nothing duplicated', async () => {
      // Shell A is not being watched. A second window of this test joins it
      // only long enough to start a command that keeps printing, then leaves.
      const dims = (await shown(page)).dims;
      const stray = await openSocket();
      stray.send(JSON.stringify({ type: 'resume', sessionId: a, cols: dims.cols, rows: dims.rows }));
      await until(() => messageAt(stray, 'ready'), 'the second window did not join the shell');
      stray.send(JSON.stringify({ type: 'input', data: `for i in $(seq 1 ${LINES}); do echo line $i; sleep 0.02; done; echo ${FLOOD_END}\r` }));
      await wait(400);
      stray.close();
      // The command goes on printing to nobody.
      await wait(6000);

      await clickChip(page, a);
      await page.waitForFunction((end) => window.__terminalOne.text().includes(end), { timeout: 40000 }, FLOOD_END);
      await wait(300);
      let state = await shown(page);
      sameScreen(state.text, 'rejoining the unwatched shell');
      resumedCleanly(state, 'rejoining the unwatched shell');
      console.log(`  replay of the unwatched shell: ${state.replay.replayChars} chars`);

      // And once more: still all there, still once.
      await clickChip(page, b);
      await clickChip(page, a);
      await page.waitForFunction((end) => window.__terminalOne.text().includes(end), { timeout: 20000 }, FLOOD_END);
      state = await shown(page);
      sameScreen(state.text, 'after another switch');
      resumedCleanly(state, 'after another switch');
    });

    await check('a rejoin at phone width, then at desktop width, shows readable text', async () => {
      await page.setViewport(PHONE);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(page);
      await page.waitForFunction((end) => window.__terminalOne.text().includes(end), { timeout: 20000 }, FLOOD_END);
      await wait(300);
      let state = await shown(page);
      assert.strictEqual(state.session, a, 'the phone lands on the same shell');
      sameScreen(state.text, 'phone width');
      resumedCleanly(state, 'phone width');
      assert.strictEqual(state.replay.transcript, true, 'a rejoin at another width is sent as plain text');
      assert.ok(state.dims.cols < 80, `the terminal was fitted to the phone after the replay (${state.dims.cols} columns)`);

      // The same width again: still whole.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(page);
      await page.waitForFunction((end) => window.__terminalOne.text().includes(end), { timeout: 20000 }, FLOOD_END);
      await wait(300);
      state = await shown(page);
      sameScreen(state.text, 'phone width again');
      resumedCleanly(state, 'phone width again');

      await page.setViewport(DESKTOP);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(page);
      await page.waitForFunction((end) => window.__terminalOne.text().includes(end), { timeout: 20000 }, FLOOD_END);
      await wait(300);
      state = await shown(page);
      assert.strictEqual(state.session, a, 'the desktop lands on the same shell');
      sameScreen(state.text, 'desktop width');
      resumedCleanly(state, 'desktop width');
      assert.ok(state.dims.cols > 80, `the terminal was fitted to the desktop after the replay (${state.dims.cols} columns)`);
      console.log(`  phone ${state.replay.replayChars} chars replayed; desktop replay ${state.replay.replayChars} chars at ${state.dims.cols}x${state.dims.rows}`);
    });

    await check('closing the window and opening a new one shows the same shell, and the other shell is kept too', async () => {
      await page.close();
      page = await openPage(DESKTOP);
      await page.waitForFunction((end) => window.__terminalOne.text().includes(end), { timeout: 20000 }, FLOOD_END);
      await wait(300);
      let state = await shown(page);
      assert.strictEqual(state.session, a, 'the new window opens on the shell the last one was viewing');
      sameScreen(state.text, 'a new window');
      resumedCleanly(state, 'a new window');

      await clickChip(page, b);
      state = await shown(page);
      assert.strictEqual(count(state.text, MARK_B), 2, 'the other shell still shows its marker, typed once and printed once');
      assert.strictEqual(count(state.text, FLOOD_END), 0, 'the two shells\' outputs are not mixed');
    });

    await check('the replay is capped: a shell that prints more than the buffer keeps the newest of it, whole lines in order', async () => {
      const firstSocket = await openSocket();
      firstSocket.send(JSON.stringify({ type: 'shell', cols: 80, rows: 24 }));
      await until(() => messageAt(firstSocket, 'ready'), 'the shell did not start');
      const flooded = firstSocket.messages.find((message) => message.type === 'ready').sessionId;
      await wait(600);
      firstSocket.send(JSON.stringify({ type: 'input', data: `seq 1 ${FLOOD_LINES}; printf '${FLOOD_END}\\n'\r` }));
      await wait(300);
      firstSocket.close();
      await wait(8000);

      const replay = async () => {
        const socket = await openSocket();
        const began = Date.now();
        socket.send(JSON.stringify({ type: 'resume', sessionId: flooded, cols: 80, rows: 24 }));
        const end = await until(() => messageAt(socket, 'replay-end'), 'replay-end did not arrive', 30000);
        const startAt = messageAt(socket, 'ready');
        const text = socket.messages.slice(startAt + 1, end).filter((message) => message.type === 'output').map((message) => message.data).join('');
        socket.close();
        return { text, ms: Date.now() - began };
      };
      const one = await replay();
      const two = await replay();
      assert.ok(one.text.includes(FLOOD_END), `the newest output is kept (replay is ${one.text.length} chars)`);
      assert.ok(one.text.length <= RESUME_BUFFER_MAX, `no more than ${RESUME_BUFFER_MAX} characters are replayed (${one.text.length})`);
      assert.ok(/^\d+\r?\n/.test(one.text), `the replay begins at the start of a line: ${JSON.stringify(one.text.slice(0, 30))}`);
      const found = [...one.text.matchAll(/(?:^|[\r\n])(\d+)(?=\r?\n)/g)].map((match) => Number(match[1]));
      const expected = Array.from({ length: found.length }, (_, index) => found[0] + index);
      assert.ok(found.length > 20000, `most of the buffer is numbered lines (${found.length})`);
      assert.deepStrictEqual(found, expected, `the retained lines run from ${found[0]} in order, each once`);
      assert.strictEqual(found[found.length - 1], FLOOD_LINES, 'the last numbered line is kept');
      assert.strictEqual(two.text, one.text, 'a second rejoin replays exactly the same');
      console.log(`  replay of ${one.text.length} chars (${(one.text.length / RESUME_BUFFER_MAX * 100).toFixed(0)}% of the cap), lines ${found[0]} to ${FLOOD_LINES}; sent in ${one.ms} ms and ${two.ms} ms`);
    });

    await check('a rejoin does not answer the shell\'s old questions, and an old instruction to the page is not obeyed again', async () => {
      // Output can ask the terminal a question ("where is the cursor?") or tell
      // it to do something ("set the clipboard"). A replay shows that output
      // again. Answered again, the answer is typed into a shell that is waiting
      // for a command. Obeyed again, the clipboard is overwritten with
      // something old every time the person comes back to the shell.
      await settled(page);
      const dims = (await shown(page)).dims;
      // Starts a shell of this test's own, at the size the page gives a shell
      // it rejoins (read after a rejoin, when the terminal is fitted) so that
      // its replay is sent as it was printed, control codes and all, and has
      // it print `lines` once nobody is watching.
      const shellPrinting = async (lines) => {
        const socket = await openSocket();
        socket.send(JSON.stringify({ type: 'shell', cols: dims.cols, rows: dims.rows }));
        await until(() => messageAt(socket, 'ready'), 'the shell did not start');
        const id = socket.messages.find((message) => message.type === 'ready').sessionId;
        await wait(600);
        socket.send(JSON.stringify({ type: 'input', data: `( sleep 0.4; ${lines} )\r` }));
        socket.close();
        await wait(1500);
        await page.waitForFunction((sessionId) => Boolean(document.querySelector(`.t1session-chip[data-session-id="${sessionId}"]`)), { timeout: 10000 }, id);
        return id;
      };
      // Rejoins `id` with nobody typing, and checks the prompt is left clean.
      const rejoin = async (id, round, shownText) => {
        await page.evaluate(() => { window.__sent.length = 0; window.__clip.length = 0; });
        await clickChip(page, id);
        await wait(1200);
        const state = await page.evaluate(() => ({
          session: document.querySelector('#sessionInfo').dataset.sessionId,
          text: window.__terminalOne.text(),
          replay: window.__resumeLog.at(-1) || null,
          sent: window.__sent.slice(),
          clip: window.__clip.slice()
        }));
        assert.strictEqual(state.session, id, `round ${round}: the chip went to the shell of this check`);
        assert.ok(state.text.includes(shownText), `round ${round}: the shell's output is shown`);
        assert.deepStrictEqual(state.sent, [], `round ${round}: the page sent nothing to the shell, as nobody typed (${state.sent.map((sent) => JSON.stringify(sent)).join(' ')})`);
        const prompt = state.text.replace(/\n+$/, '').split('\n').at(-1).trimEnd();
        assert.ok(prompt.endsWith('$'), `round ${round}: nothing is left sitting at the prompt (${JSON.stringify(prompt)})`);
        return state;
      };

      const asking = await shellPrinting(`printf 'ASK-ONCE\\e[6nDONE-ONCE\\n'`);
      for (const round of [1, 2]) {
        if (round === 2) { await clickChip(page, b); await wait(300); }
        const state = await rejoin(asking, round, 'DONE-ONCE');
        assert.strictEqual(state.replay && state.replay.transcript, false, `round ${round}: this shell's replay is sent as it was printed`);
        assert.deepStrictEqual(state.clip, [], `round ${round}: nothing set the clipboard`);
      }

      const telling = await shellPrinting(`printf '\\e]52;c;${CLIP_CODE}\\aCLIP-ONCE\\n'`);
      let state = await rejoin(telling, 1, 'CLIP-ONCE');
      assert.strictEqual(state.replay && state.replay.transcript, false, 'the instruction is replayed as it was printed');
      assert.deepStrictEqual(state.clip, [CLIP_TEXT], `the instruction set the clipboard once, when its output was first shown (${JSON.stringify(state.clip)})`);
      // The server's rule, that an instruction is replayed only with output
      // nobody has seen yet, is checked over the socket in the next check. On
      // the page: not obeyed a second time.
      await clickChip(page, b);
      await wait(300);
      state = await rejoin(telling, 2, 'CLIP-ONCE');
      assert.deepStrictEqual(state.clip, [], `the instruction did not set the clipboard again (${JSON.stringify(state.clip)})`);
    });

    await check('an instruction in the output is replayed with output nobody has seen yet, and not again after that', async () => {
      const instruction = `\x1b]52;c;${CLIP_CODE}\x07`;
      const socket = await openSocket();
      socket.send(JSON.stringify({ type: 'shell', cols: 80, rows: 24 }));
      await until(() => messageAt(socket, 'ready'), 'the shell did not start');
      const d = socket.messages.find((message) => message.type === 'ready').sessionId;
      await wait(600);
      const printLater = `printf '\\e]52;c;${CLIP_CODE}\\a%s\\n'`;
      // Printed once this socket has left, so nobody sees it live.
      socket.send(JSON.stringify({ type: 'input', data: `( sleep 0.4; ${printLater} CLIP-ONE )\r` }));
      socket.close();
      await wait(1500);

      const replayOf = async () => {
        const viewer = await openSocket();
        viewer.send(JSON.stringify({ type: 'resume', sessionId: d, cols: 80, rows: 24 }));
        const end = await until(() => messageAt(viewer, 'replay-end'), 'replay-end did not arrive', 30000);
        const text = viewer.messages.slice(messageAt(viewer, 'ready') + 1, end).filter((message) => message.type === 'output').map((message) => message.data).join('');
        viewer.close();
        return text;
      };
      const first = await replayOf();
      assert.ok(first.includes('CLIP-ONE'), 'the output nobody had seen is shown');
      assert.strictEqual(count(first, instruction), 1, 'with its instruction, once');

      // The same instruction printed again while nobody watches, after a rejoin.
      const again = await openSocket();
      again.send(JSON.stringify({ type: 'resume', sessionId: d, cols: 80, rows: 24 }));
      await until(() => messageAt(again, 'replay-end'), 'replay-end did not arrive', 30000);
      again.send(JSON.stringify({ type: 'input', data: `( sleep 0.4; ${printLater} CLIP-TWO )\r` }));
      again.close();
      await wait(1500);

      const second = await replayOf();
      assert.ok(second.includes('CLIP-ONE') && second.includes('CLIP-TWO'), 'both outputs are still shown in full');
      assert.ok(second.indexOf('CLIP-TWO') > second.indexOf('CLIP-ONE'), 'in order');
      assert.strictEqual(count(second, instruction), 1, 'the earlier instruction is not replayed again; the newer one is, once');
      const third = await replayOf();
      assert.ok(third.includes('CLIP-ONE') && third.includes('CLIP-TWO'), 'the outputs are still shown in full');
      assert.strictEqual(count(third, instruction), 0, 'a third rejoin replays no instruction at all');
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
