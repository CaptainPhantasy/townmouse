'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const dom = require('./browser-dom');
const { resolveChrome, missingBrowserMessage } = require('./chrome-resolve');
const { profileDir, headless: useHeadless } = require('./chrome-profile');
const { ownerPageRefusal } = require('./owner-page');

// How many past observations a session keeps. Enough for an agent to compare a
// few steps back; bounded so a long session cannot grow without limit.
const MAX_OBSERVATIONS = 20;
// Ref records are cheap but should not accumulate forever across navigations.
const MAX_REF_RECORDS = 4000;
const MAX_ACTION_TEXT = 10000;

// ── Pictures for someone watching a page ────────────────────────────────────
//
// The numbers come from measuring this Chrome on a desktop-class machine: one
// 1280x800 picture of a page with real content costs about 0.6 ms of Chrome's
// time to encode, and a picture asked for one by one (Page.captureScreenshot)
// takes 65 to 85 ms, so twelve to fifteen a second at the very most. Chrome
// pushing its own pictures (Page.startScreencast) reaches 60 a second if
// unheld, so the pace is set here rather than left to Chrome.
const PICTURE_QUALITY = 75;
const PICTURE_PERIOD_MS = 1000 / 30; // one pane: thirty pictures a second
const ALL_PICTURES_PERIOD_MS = 1000 / 48; // every pane together: forty-eight
// Right after an action on the page the next picture is not held back, so the
// person sees what they did at once. This is the closest two of those may be.
const HURRY_PERIOD_MS = 1000 / 60;
// A viewer renews this with every request. When it runs out, nobody is looking
// and the screencast stops, whether or not the viewer said goodbye.
const VIEW_LEASE_MS = 1500;
// Viewer requests waiting for a picture hold a connection each. The same count
// terminal streams allow, so two of a browser's six stay free for input.
const WAITING_VIEWERS_MAX = 4;
const PICTURE_WAIT_MAX_MS = 2000;
// A screencast that has sent nothing by then is treated as not working, and
// pictures are taken one by one instead until it is tried again. A stream
// cannot start while its page is still opening, which is exactly when a new
// pane gets its first look, so the retry is quick.
const CAST_GRACE_MS = 600;
const CAST_RETRY_MS = 500;
// What Chrome answers a page command with while the page is still opening.
const OPENING_PAGE = /Not attached to an active page/;
const OPENING_PAGE_RETRY_MS = 50;
const OPENING_PAGE_WAIT_MS = 2000;
// With no usable picture in hand (a first look, just after a resize), this is
// how long Chrome's own next picture is given before one is taken instead. It
// normally comes within 30 ms; a capture takes 65 to 85.
const PICTURE_GRACE_MS = 300;
// Title and history are read from the page at most this often for a viewer.
const METADATA_PERIOD_MS = 1000;

// The pixel size of a JPEG, read from its own header. A picture is labelled
// with this and never with what the viewport is believed to be at the time.
function jpegSize(buffer) {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + buffer.readUInt16BE(offset + 2);
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A page read that must not hold a response: the page may be mid-navigation.
async function promptly(promise, ms, fallback) {
  return Promise.race([promise, sleep(ms).then(() => fallback)]);
}

// Action result statuses. These distinguish "the instruction was received" from
// "the instruction happened", which is the point of the assessment.
const STATUS = {
  completed: 'completed',
  missing: 'missing',
  wrongKind: 'wrong-kind',
  failed: 'failed',
  stale: 'stale',
  unconfirmed: 'unconfirmed'
};

const STATUS_HTTP = {
  completed: 200,
  missing: 404,
  'wrong-kind': 400,
  failed: 500,
  stale: 409,
  unconfirmed: 200
};

/**
 * Whether a pid still exists. Permission is not absence: a live process owned
 * by another user refuses the signal with EPERM, and treating that as "gone"
 * would let two servers share one browser.
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function installBrowserWorkspace(app) {
  const humanKey = crypto.randomBytes(32).toString('hex');
  const MAX_BROWSER_TABS = 32;
  const sessions = new Map();
  let browserPromise;
  let opening = 0;
  let observationCounter = 0;
  // Shared by every pane: when the last picture of any pane was due, and how
  // many viewer requests are holding a connection while they wait.
  let lastPictureAt = 0;
  let waitingViewers = 0;

  const resolveEngine = () => resolveChrome();
  const engineStatus = () => {
    const chrome = resolveEngine();
    return chrome
      ? { engine: 'ready', path: chrome.path, source: chrome.source }
      : { engine: 'missing', path: null, source: null };
  };


  // The browser runs against its own profile directory, so it is a separate
  // Chrome instance from the one the operator is using. Their profile, windows
  // and sessions are never opened, reused or closed by this workspace.
  //
  // Chrome is a singleton per profile directory, so a second launch into a live
  // profile fails. Reuse our own leftover instance when one is still running,
  // and launch only when there is none.
  const runningDebugPort = async (profile) => {
    try {
      const raw = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
      const port = Number((String(raw).match(/^[0-9]+/) || [])[0]);
      if (!Number.isInteger(port) || port <= 0) return null;
      const probe = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1500)
      });
      return probe.ok ? port : null;
    } catch (_) {
      return null;
    }
  };

  const attachOrLaunch = async ({ unsandboxed, chrome }) => {
    let profile = profileDir();
    try {
      await fs.promises.mkdir(profile, { recursive: true, mode: 0o700 });
    } catch (_) { /* the launch below reports a usable error */ }

    activeProfile = profile;
    const owner = await readOwner(profile);
    if (owner && owner.pid !== process.pid && pidAlive(owner.pid)) {
      profile = `${profile}-${process.env.PORT || 'alt'}`;
      try { await fs.promises.mkdir(profile, { recursive: true, mode: 0o700 }); } catch (_) { /* reported at launch */ }
      activeProfile = profile;
    }

    const port = await runningDebugPort(profile);
    if (port) {
      try {
        const attached = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` });
        await claimOwnership(profile);
        return attached;
      } catch (_) { /* a stale port file; fall through to a fresh launch */ }
    }

    const launched = await puppeteer.launch({
      // A real browser on the operator's display: they can watch the work, sign
      // in when a site asks, and take the mouse for a step that needs a human.
      // Headless is for CI and tests, where there is no window to draw.
      headless: useHeadless(),
      userDataDir: profile,
      args: [
        ...(unsandboxed ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
        '--disable-dev-shm-usage', '--disable-gpu', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        '--no-first-run', '--no-default-browser-check'
      ],
      ...(chrome ? { executablePath: chrome.path } : {})
    });
    await claimOwnership(profile);
    return launched;
  };


  // An agent tab is an isolated context, and an isolated context writes nothing
  // to the profile directory. Without a saved cookie jar the agent signs in
  // again on every restart, which is the failure this change exists to remove.
  // The agent's cookies are saved into the profile and restored into each new
  // agent context. Human tabs are never saved and never seeded from this file.
  // The directory this instance actually launched against, which differs from
  // the shared default when another server owns it.
  let activeProfile = null;
  const currentProfile = () => activeProfile || profileDir();
  const agentSessionPath = () => path.join(currentProfile(), 'agent-session.json');

  const readAgentSession = async () => {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(agentSessionPath(), 'utf8'));
      return Array.isArray(parsed.cookies) ? parsed.cookies : [];
    } catch (_) { return []; }
  };

  const writeAgentSession = async (cookies) => {
    try {
      // The jar holds live session cookies. Owner-only, like the other secret
      // files this project writes.
      await fs.promises.mkdir(currentProfile(), { recursive: true, mode: 0o700 });
      const file = agentSessionPath();
      await fs.promises.writeFile(
        file,
        JSON.stringify({ savedAt: new Date().toISOString(), cookies }),
        { mode: 0o600 }
      );
      // writeFile's mode only applies when it creates the file.
      await fs.promises.chmod(file, 0o600).catch(() => {});
    } catch (_) { /* best effort */ }
  };

  // Returns the cookies, or null when the page cannot be read. An empty list
  // means "this page has no cookies" and is authoritative; null means "no
  // answer", which must never be mistaken for a page that deleted everything.
  const exportCookies = async (page) => {
    try {
      const cdp = await page.createCDPSession();
      const { cookies } = await cdp.send('Network.getAllCookies');
      await cdp.detach();
      return cookies || [];
    } catch (_) { return null; }
  };

  const cookieKey = (c) => c.name + '|' + c.domain + '|' + c.path;
  // Everything that can change without the name changing: a site that renews
  // a login reissues the same value with a later expiry.
  const cookieStamp = (c) => [c.value, c.expires, c.session ? '1' : '0', c.secure ? '1' : '0', c.httpOnly ? '1' : '0'].join('|');

  // Returns the keys this tab started with, so a later save can tell an
  // addition from a deletion instead of guessing.
  const restoreAgentSession = async (page) => {
    const cookies = await readAgentSession();
    if (!cookies.length) return new Map();
    try {
      const cdp = await page.createCDPSession();
      await cdp.send('Network.setCookies', { cookies });
      await cdp.detach();
    } catch (_) { /* an unreadable jar must not block the tab */ }
    return new Map(cookies.map((c) => [cookieKey(c), cookieStamp(c)]));
  };

  const reconcileAgentSession = async (s) => {
    try {
      // Reconcile this tab against what it started with, rather than replacing
      // the file. A cookie this tab deleted disappears from the saved set, while
      // cookies other tabs signed in to are left alone — including tabs that
      // already closed, whose logins are only in the file.
      const base = await readAgentSession();
      const restored = s.restoredCookieValues || new Map();
      const current = await exportCookies(s.page);
      // A closed or crashed page is not a page that signed out. Leave the
      // saved jar exactly as it was.
      if (!current) return;
      const currentKeys = new Set(current.map(cookieKey));
      const byKey = new Map(base.map((c) => [cookieKey(c), c]));
      for (const key of restored.keys()) {
        if (!currentKeys.has(key)) byKey.delete(key);
      }
      for (const cookie of current) {
        const key = cookieKey(cookie);
        // A pane that never touched this cookie must not overwrite a newer
        // value another pane already saved.
        if (restored.has(key) && restored.get(key) === cookieStamp(cookie)) continue;
        byKey.set(key, cookie);
      }
      await writeAgentSession([...byKey.values()]);
    } catch (_) { /* best effort */ }
  };

  // A person can close the pane with Chrome's own close button, which never
  // reaches the application's close path. Saving shortly after each navigation
  // keeps the login on disk before that can happen.
  const scheduleAgentSave = (s) => {
    if (s.kind !== 'agent') return;
    if (s.saveTimer) clearTimeout(s.saveTimer);
    s.saveTimer = setTimeout(() => { saveAgentSession(s).catch(() => {}); }, 2000);
    if (typeof s.saveTimer.unref === 'function') s.saveTimer.unref();
  };

  // Reconcile is read-modify-write. Two panes closing at once would both read
  // the same file and the later write would discard the earlier pane's logins,
  // so the whole operation runs in one chain.
  let agentSessionWrite = Promise.resolve();
  const saveAgentSession = (s) => {
    const next = agentSessionWrite
      .then(() => reconcileAgentSession(s))
      .catch(() => {});
    agentSessionWrite = next;
    return next;
  };

  // Ownership: two servers on one account must not share one browser. A live
  // owner is not an abandoned browser, and attaching would let either server
  // close the other's panes, so the second instance takes its own directory.
  const browserOwnerPath = (profile) => path.join(profile, 'owner.json');

  const readOwner = async (profile) => {
    try { return JSON.parse(await fs.promises.readFile(browserOwnerPath(profile), 'utf8')); }
    catch (_) { return null; }
  };

  const claimOwnership = async (profile) => {
    try {
      const port = await runningDebugPort(profile);
      await fs.promises.writeFile(
        browserOwnerPath(profile),
        JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() })
      );
    } catch (_) { /* advisory only */ }
  };

  const engine = () => {
    if (!browserPromise) {
      // Keep Chromium's renderer sandbox by default. Containers and CI runners
      // without user namespaces need an explicit opt-out; it is never implied
      // by running with elevated privileges or by opening an untrusted page.
      const unsandboxed = process.env.CI === 'true' || process.env.TOWNMOUSE_CHROMIUM_NO_SANDBOX === '1';
      // A packaged install may have neither Puppeteer's download (npm 12 skips
      // install scripts) nor a configured path; find an existing browser first.
      const chrome = resolveEngine();
      browserPromise = attachOrLaunch({ unsandboxed, chrome }).then((browser) => {
        browser.on('disconnected', () => {
          browserPromise = null;
          // Every session belonged to the dead browser. Clearing the map lets
          // the UI reconcile instead of offering unclosable ghost tabs.
          for (const s of sessions.values()) settlePictures(s);
          sessions.clear();
        });
        return browser;
      }).catch((error) => {
        browserPromise = null;
        if (!chrome) throw new Error(`${missingBrowserMessage()}\n\n${error.message}`);
        throw error;
      });
    }
    return browserPromise;
  };

  const human = (req) => req.get('X-Workspace-Key') === humanKey;

  // No password value ever leaves the server. The page reports what it holds
  // about a control (its value and its type), and this is the one place that
  // decides what may go on: a password field's value is dropped and the field
  // is marked redacted, as the catalog already does inside the page. Every
  // path a control description takes into a result passes through here, so a
  // new action or route cannot forget. Typing into the field is untouched:
  // only what comes back is masked.
  function redactControl(control) {
    if (!control || typeof control !== 'object') return control;
    const type = String(control.type ?? control.kind ?? '').toLowerCase();
    if (type !== 'password') return control;
    return { ...control, value: null, redacted: true };
  }

  const describe = (s) => ({
    id: s.id,
    kind: s.kind,
    permission: s.permission,
    url: s.page.url(),
    title: s.title || 'New tab',
    dialog: s.dialog || null,
    sizing: s.sizing,
    viewport: { width: s.width, height: s.height }
  });

  // Screenshot capture and viewport changes share one page. Serialize them or
  // a resize can land mid-capture and label an old-size image with new
  // dimensions, which makes pane click mapping land in the wrong place.
  const enqueue = (s, task) => {
    const work = (s.queue || Promise.resolve()).then(task, task);
    s.queue = work.catch(() => {});
    return work;
  };

  // Work that touches the page is serialized by the operation itself (each
  // `…Tab` function calls `enqueue`). The route wrapper must not enqueue again:
  // nesting the same queue would make the inner task wait for the outer one.
  const route = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await fn(req, res);
    } catch (error) {
      const body = error.body || { error: error.message };
      res.status(error.status || 400).json(body);
    }
  };

  function deny(message, status = 403, body) {
    throw Object.assign(new Error(message), { status, body });
  }

  function session(req, control = false) {
    const s = sessions.get(req.params.id);
    if (!s) deny('Browser tab no longer exists.', 404);
    if (s.internal) deny('This browser belongs to a pane workspace.', 403);
    if (!human(req)) {
      if (req.get('Authorization') !== 'Bearer ' + s.token) deny('Browser access token required.');
      if (s.permission === 'private' || (control && s.permission !== 'control')) deny('The owner has not granted this browser permission.');
    }
    return s;
  }

  function address(value) {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) {
      deny('Use an HTTP or HTTPS address without embedded credentials.', 400);
    }
    return u.href;
  }

  // A popup can fire before its main frame exists; calling popup.url() then
  // throws asynchronously and used to take the whole server down. Never let
  // popup bookkeeping escape the emitter.
  function followPopup(popup, page) {
    void (async () => {
      try {
        await Promise.resolve();
        let popupUrl = '';
        try { popupUrl = popup.url(); } catch (_) { popupUrl = ''; }
        if (!popupUrl || popupUrl === 'about:blank') {
          // window.open('', name) starts blank and is navigated by script a
          // moment later. Wait for the real address before deciding.
          popupUrl = await new Promise((resolve) => {
            const timer = setTimeout(() => {
              try { resolve(popup.url()); } catch (_) { resolve(''); }
            }, 2500);
            const check = () => {
              let candidate = '';
              try { candidate = popup.url(); } catch (_) { /* frame not ready */ }
              if (candidate && candidate !== 'about:blank') {
                clearTimeout(timer);
                resolve(candidate);
              }
            };
            popup.on('framenavigated', check);
            popup.on('load', check);
            popup.once('close', () => { clearTimeout(timer); resolve(''); });
          });
        }
        await popup.close().catch(() => {});
        if (popupUrl && popupUrl !== 'about:blank' && /^https?:/i.test(popupUrl)) {
          await page.goto(address(popupUrl)).catch(() => {});
        }
      } catch (_) {
        try { await popup.close(); } catch (_) { /* already gone */ }
      }
    })();
  }

  // A JS dialog blocks the page until answered. Keep it open long enough for
  // the human or agent to answer through the UI/API, then dismiss so a forgotten
  // tab cannot stay wedged forever. Never dismiss silently at t=0.
  function attachDialog(s) {
    s.page.on('dialog', (dialog) => {
      clearTimeout(s.dialogTimer);
      s.dialog = {
        id: crypto.randomUUID(),
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: typeof dialog.defaultValue === 'function' ? dialog.defaultValue() : '',
        at: new Date().toISOString()
      };
      s.pendingDialog = dialog;
      s.dialogTimer = setTimeout(async () => {
        if (s.pendingDialog !== dialog) return;
        s.pendingDialog = null;
        s.lastDialog = { ...s.dialog, timedOut: true };
        s.dialog = null;
        try { await dialog.dismiss(); } catch (_) { /* page or dialog already gone */ }
      }, 30000);
      s.dialogTimer.unref?.();
    });
  }

  async function respondDialog(id, action, text) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    if (!['accept', 'dismiss'].includes(action)) deny('Dialog action must be accept or dismiss.', 400);
    const dialog = s.pendingDialog;
    if (!dialog) deny('No page dialog is waiting for an answer.', 409);
    clearTimeout(s.dialogTimer);
    s.dialogTimer = null;
    s.lastDialog = { ...s.dialog, answered: action, answeredAt: new Date().toISOString() };
    s.pendingDialog = null;
    s.dialog = null;
    try {
      if (action === 'accept') await dialog.accept(typeof text === 'string' ? text : undefined);
      else await dialog.dismiss();
    } catch (error) {
      deny(`The page dialog could not be answered: ${error.message}`, 409);
    }
    // The page can draw again from here on; a viewer should see it at once.
    hurryCast(s);
    return describe(s);
  }

  // ── Observation bookkeeping ───────────────────────────────────────────────

  function currentPage(s) {
    return {
      width: s.width,
      height: s.height,
      url: (() => { try { return s.page.url(); } catch (_) { return ''; } })(),
      title: s.title || ''
    };
  }

  function recordObservation(s, extra = {}) {
    observationCounter += 1;
    const observation = {
      id: observationCounter,
      capturedAt: new Date().toISOString(),
      width: s.width,
      height: s.height,
      scrollX: 0,
      scrollY: 0,
      url: (() => { try { return s.page.url(); } catch (_) { return ''; } })(),
      title: s.title || '',
      revision: s.revision,
      layoutHash: '',
      ...extra
    };
    s.observations.set(observation.id, observation);
    s.observationOrder.push(observation.id);
    while (s.observationOrder.length > MAX_OBSERVATIONS) {
      const evicted = s.observationOrder.shift();
      s.observations.delete(evicted);
    }
    s.lastObservationId = observation.id;
    return observation;
  }

  function rememberRef(s, descriptor, observationId) {
    s.refRecords.set(descriptor.ref, {
      observationId,
      role: descriptor.role,
      name: descriptor.name,
      tag: descriptor.tag,
      frame: descriptor.frame,
      seenAt: Date.now()
    });
    while (s.refRecords.size > MAX_REF_RECORDS) {
      const oldest = s.refRecords.keys().next();
      if (oldest.done) break;
      s.refRecords.delete(oldest.value);
    }
  }

  // ── Action helpers ────────────────────────────────────────────────────────

  function result(status, extra = {}) {
    return {
      ok: status !== STATUS.stale && status !== STATUS.missing && status !== STATUS.failed && status !== STATUS.wrongKind,
      status,
      httpStatus: STATUS_HTTP[status] || 200,
      ...extra
    };
  }

  function parseKeyCombo(spec) {
    const raw = String(spec || '').trim();
    if (!raw || raw.length > 60) deny('Invalid key name.', 400);
    const parts = raw.split('+').map((part) => part.trim()).filter(Boolean);
    const keyToken = parts.pop();
    if (!keyToken) deny('Invalid key name.', 400);
    const modifiers = { ctrl: false, alt: false, shift: false, meta: false };
    for (const part of parts) {
      const name = part.toLowerCase();
      if (name === 'ctrl' || name === 'control') modifiers.ctrl = true;
      else if (name === 'alt' || name === 'option') modifiers.alt = true;
      else if (name === 'shift') modifiers.shift = true;
      else if (name === 'meta' || name === 'cmd' || name === 'command' || name === 'super') modifiers.meta = true;
      else deny(`Unknown modifier: ${part}`, 400);
    }
    // Puppeteer accepts single characters as-is and named keys in title case.
    const named = {
      enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab',
      space: ' ', backspace: 'Backspace', delete: 'Delete', insert: 'Insert',
      up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
      home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown'
    };
    const lower = keyToken.toLowerCase();
    let key = named[lower];
    if (!key) {
      if (keyToken.length === 1) key = keyToken;
      else if (/^f\d{1,2}$/i.test(keyToken)) key = keyToken.toUpperCase();
      else key = keyToken;
    }
    return { key, modifiers };
  }

  async function pressCombo(page, spec) {
    const { key, modifiers } = parseKeyCombo(spec);
    const down = [];
    if (modifiers.ctrl) down.push('Control');
    if (modifiers.alt) down.push('Alt');
    if (modifiers.shift) down.push('Shift');
    if (modifiers.meta) down.push('Meta');
    for (const modifier of down) await page.keyboard.down(modifier);
    try {
      await page.keyboard.press(key);
    } finally {
      for (const modifier of down.reverse()) await page.keyboard.up(modifier);
    }
  }

  function point(s, data) {
    const x = Number(data.x);
    const y = Number(data.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > s.width || y > s.height) {
      deny('Invalid pointer position.', 400);
    }
    return { x, y };
  }

  async function targetFromRef(s, ref) {
    if (!ref || typeof ref !== 'string') deny('A ref is required.', 400);
    const handle = await dom.resolveRef(s.page, ref);
    if (!handle) {
      const record = s.refRecords.get(ref);
      const stale = record && record.observationId !== undefined && !s.observations.has(record.observationId);
      return {
        status: STATUS.missing,
        message: stale || !record
          ? `Element ${ref} is not on the page. Look again with a fresh observation.`
          : `Element ${ref} is no longer present.`
      };
    }
    // Identity check: the marker could survive while the node was replaced by a
    // different control in a re-render.
    let current = null;
    try {
      current = await handle.evaluate((node) => ({
        tag: node.tagName ? node.tagName.toLowerCase() : '',
        role: (node.getAttribute && node.getAttribute('role')) || '',
        name: ((node.getAttribute && (node.getAttribute('aria-label') || node.getAttribute('placeholder'))) || '')
          || (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        box: (() => {
          const rect = node.getBoundingClientRect();
          return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
        })()
      }));
    } catch (_) { current = null; }
    const record = s.refRecords.get(ref);
    // A surviving marker normally means the same node. The tag check catches a
    // cloned or replaced node that inherited the attribute. The label is not
    // compared: text legitimately changes on the same control ("Save" →
    // "Saved") and that is not a stale target.
    const stale = Boolean(record && current && record.tag && current.tag && record.tag !== current.tag);
    return { status: stale ? STATUS.stale : STATUS.completed, handle, current, record };
  }

  async function assertFreshObservation(s, observationId) {
    const id = Number(observationId);
    if (!Number.isFinite(id)) deny('observation must be a number.', 400);
    const observation = s.observations.get(id);
    if (!observation) {
      deny('That observation is out of date. Look again before clicking.', 409, {
        ok: false,
        status: STATUS.stale,
        code: 'STALE_OBSERVATION',
        message: `Observation ${id} is no longer held. Take a fresh observation and use its numbers.`,
        latestObservationId: s.lastObservationId || null
      });
    }
    const current = await dom.signature(s.page);
    const changed = observation.revision !== s.revision ||
      observation.layoutHash !== current.hash ||
      Math.abs((observation.scrollX || 0) - current.scrollX) > 2 ||
      Math.abs((observation.scrollY || 0) - current.scrollY) > 2;
    if (changed) {
      deny('That target is out of date. Look again before clicking.', 409, {
        ok: false,
        status: STATUS.stale,
        code: 'STALE_OBSERVATION',
        message: 'The page changed since that observation. Look again before clicking, then use the fresh observation\'s numbers.',
        observationId: id,
        latestObservationId: s.lastObservationId || null
      });
    }
    return observation;
  }

  // ── Sessions ──────────────────────────────────────────────────────────────

  function initSession(fields) {
    return {
      observations: new Map(),
      observationOrder: [],
      lastObservationId: null,
      refRecords: new Map(),
      nextRef: 0,
      revision: 0,
      sizing: 'fit',
      fixedWidth: 1280,
      fixedHeight: 800,
      queue: Promise.resolve(),
      // One protocol session for the page, made on first use.
      cdp: null,
      // The newest picture of the page, with the size it really has in pixels.
      frame: null,
      frameSeq: 0,
      // Who is watching: a lease renewed by each viewer request, and Chrome's
      // own picture stream while it holds.
      viewLease: 0,
      viewTimer: null,
      cast: null,
      castFailedAt: 0,
      // Viewer requests waiting for the next picture.
      waiters: new Set(),
      titleAt: 0,
      history: { canGoBack: false, canGoForward: false },
      historyAt: 0,
      ...fields
    };
  }

  function wireSession(s) {
    attachDialog(s);
    s.page.on('popup', (popup) => followPopup(popup, s.page));
    // Any navigation in any frame invalidates coordinate targets, because the
    // layout is no longer the one that was observed.
    s.page.on('framenavigated', () => { s.revision += 1; });
  }

  // Internal control surface for the pane workspace. These bypass the human
  // header key because the caller already holds the pane workspace token.
  async function createTab(kind = 'agent', url) {
    if (sessions.size + opening >= MAX_BROWSER_TABS) deny('Close a browser pane before opening another.', 409);
    opening++;
    let context;
    let s;
    try {
      context = await (await engine()).createBrowserContext();
      const page = await context.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      const restoredCookieValues = kind === 'agent' ? await restoreAgentSession(page) : new Map();
      s = initSession({
        id: crypto.randomUUID(),
        token: crypto.randomBytes(32).toString('hex'),
        page,
        context,
        kind,
        width: 1280,
        height: 800,
        permission: kind === 'agent' ? 'control' : 'private',
        internal: true
      });
      s.restoredCookieValues = restoredCookieValues;
      wireSession(s);
      // Register before navigation. A page that opens a dialog on load would
      // otherwise block goto while the pane is invisible and impossible to
      // answer; the snapshot route can now return the dialog immediately.
      sessions.set(s.id, s);
      page.once('close', () => {
        if (s.saveTimer) clearTimeout(s.saveTimer);
        sessions.delete(s.id);
      });
      page.on('framenavigated', () => scheduleAgentSave(s));
      if (url) {
        s.navigation = page.goto(address(url), { waitUntil: 'domcontentloaded', timeout: 30000 })
          .then(() => page.title())
          .then((title) => { s.title = title; })
          .catch(() => { /* the snapshot route reports the failure */ });
      } else {
        s.title = await page.title();
      }
      return describe(s);
    } catch (error) {
      if (s) sessions.delete(s.id);
      if (context) await context.close().catch(() => {});
      throw error;
    } finally {
      opening--;
    }
  }

  // One protocol session per page for its whole life. It used to be made and
  // detached around every picture, which was pure overhead.
  function cdpSession(s) {
    if (!s.cdp) {
      const pending = s.page.createCDPSession().then((client) => {
        client.on('disconnected', () => {
          if (s.cdp === pending) s.cdp = null;
          if (s.cast && s.cast.client === client) { clearTimeout(s.cast.timer); s.cast = null; }
        });
        return client;
      });
      pending.catch(() => { if (s.cdp === pending) s.cdp = null; });
      s.cdp = pending;
    }
    return s.cdp;
  }

  async function historyState(s) {
    try {
      const client = await cdpSession(s);
      const history = await client.send('Page.getNavigationHistory', {}, { timeout: 2000 });
      return {
        canGoBack: Number(history.currentIndex) > 0,
        canGoForward: Number(history.currentIndex) < (history.entries || []).length - 1
      };
    } catch (_) {
      return { ...s.history };
    }
  }

  async function capture(s) {
    const client = await cdpSession(s);
    return client.send('Page.captureScreenshot', { format: 'jpeg', quality: PICTURE_QUALITY, captureBeyondViewport: false }, { timeout: 10000 });
  }

  async function refreshTitle(s) {
    try { s.title = await promptly(s.page.title(), 1500, s.title); } catch (_) { /* page gone */ }
  }

  // ── The picture stream for someone watching ───────────────────────────────
  //
  // A person's viewer asks with `watch=1` while its pane is on screen. While
  // such a request has arrived within VIEW_LEASE_MS, Chrome itself sends a
  // picture each time the page repaints (Page.startScreencast): a still page
  // costs nothing, and a changing one is shown as it changes. Agents never
  // send `watch`; an observation is its own capture, when it is asked for.
  //
  // Chrome sends its next picture only once the last one is acknowledged, and
  // an acknowledgement is held to one pane period and one all-panes period. So
  // each pane is capped and all the panes together are capped. Measured: about
  // 1.05 pictures for each acknowledgement once a stream is running. (In its
  // first 150 ms a stream sends five or six pictures before that takes hold,
  // and while an acknowledgement is held Chrome may have two more ready; that
  // is Chrome's own doing, and bounded.) The picture itself is handed over the
  // moment it arrives; only Chrome's leave to make the next one waits.
  //
  // A picture Chrome pushes can have been taken at any moment, including
  // while the viewport is being changed. It is accepted only if its own pixel
  // size is the viewport's, so a picture is never labelled with a size that is
  // not its own and click mapping stays exact. Pictures taken on request still
  // run inside the session queue, as before, and so never meet a resize.

  const viewLeased = (s) => s.viewLease > Date.now();

  const wakeViewers = (s) => { for (const waiter of [...s.waiters]) waiter.wake(); };

  async function startCast(s) {
    if (Date.now() - s.castFailedAt < CAST_RETRY_MS) return;
    const client = await cdpSession(s);
    if (s.cast || !viewLeased(s)) return;
    const cast = { client, listener: null, timer: null, held: null, slot: 0, acked: 0, healthy: false, startedAt: Date.now() };
    cast.listener = (event) => onCastFrame(s, cast, event);
    s.cast = cast;
    client.on('Page.screencastFrame', cast.listener);
    try {
      await client.send('Page.startScreencast', { format: 'jpeg', quality: PICTURE_QUALITY });
    } catch (error) {
      if (s.cast === cast) s.cast = null;
      await detachCast(cast);
      s.castFailedAt = Date.now();
      throw error;
    }
  }

  async function detachCast(cast) {
    clearTimeout(cast.timer);
    cast.client.off('Page.screencastFrame', cast.listener);
    await cast.client.send('Page.stopScreencast').catch(() => {});
  }

  async function stopCast(s) {
    const cast = s.cast;
    s.cast = null;
    if (cast) await detachCast(cast);
  }

  function onCastFrame(s, cast, event) {
    if (s.cast !== cast) return;
    const now = performance.now();
    const acknowledge = () => {
      if (s.cast !== cast) return;
      cast.acked = performance.now();
      cast.client.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
    };
    cast.healthy = true;
    const size = jpegSize(Buffer.from(event.data, 'base64'));
    if (!size || size.width !== s.width || size.height !== s.height) {
      // Taken while the viewport was changing: not a picture of the page as it is.
      acknowledge();
      return;
    }
    // When Chrome may send its next picture. The pace applies to every picture
    // it sends, whether or not this one is kept.
    cast.slot = Math.max(now, cast.slot + PICTURE_PERIOD_MS, lastPictureAt + ALL_PICTURES_PERIOD_MS);
    lastPictureAt = cast.slot;
    if (cast.slot > now) {
      cast.held = acknowledge;
      cast.timer = setTimeout(() => { cast.timer = null; cast.held = null; acknowledge(); }, cast.slot - now);
    } else {
      acknowledge();
    }
    // The same picture as the one held (the stream's first, right after one
    // was taken for a first look): nothing changed, and nothing is sent.
    if (s.frame && s.frame.data === event.data) return;
    s.frameSeq += 1;
    s.frame = { seq: s.frameSeq, data: event.data, width: size.width, height: size.height, at: new Date().toISOString() };
    wakeViewers(s);
  }

  // An action just happened on a page someone is watching. The picture whose
  // acknowledgement is being held shows the page from before the action; let it
  // through now so the next picture, the one with the action, is not kept
  // waiting. The slot it was given stays taken, so the pane keeps its pace.
  function hurryCast(s) {
    const cast = s.cast;
    if (!cast || !cast.timer) return;
    const now = performance.now();
    if (now - cast.acked < HURRY_PERIOD_MS) return;
    clearTimeout(cast.timer);
    cast.timer = null;
    const release = cast.held;
    cast.held = null;
    if (release) release();
  }

  function leaseViewer(s) {
    const lapsed = !viewLeased(s);
    s.viewLease = Date.now() + VIEW_LEASE_MS;
    clearTimeout(s.viewTimer);
    s.viewTimer = setTimeout(() => {
      s.viewTimer = null;
      if (!viewLeased(s)) stopCast(s).catch(() => {});
    }, VIEW_LEASE_MS + 100).unref?.();
    if (s.cast) return Promise.resolve();
    // Nobody was watching, so the picture held may be from any time since: the
    // first request waits for a fresh one. With the lease still valid (the
    // stream stopped for another reason) the picture is kept until one comes.
    if (lapsed) s.frame = null;
    return startCast(s).catch(() => {});
  }

  const castBroken = (s) => (s.cast
    ? !s.cast.healthy && Date.now() - s.cast.startedAt > CAST_GRACE_MS
    : viewLeased(s) && Date.now() - s.castFailedAt < CAST_RETRY_MS);

  const currentPicture = (s) => (s.frame && s.frame.width === s.width && s.frame.height === s.height ? s.frame : null);

  // End a wait when the viewer goes away or the page is gone.
  function waitForPicture(s, wait, signal) {
    if (signal?.aborted || waitingViewers >= WAITING_VIEWERS_MAX) return Promise.resolve('skipped');
    return new Promise((resolve) => {
      const waiter = {};
      const finish = (outcome) => {
        clearTimeout(timer);
        s.waiters.delete(waiter);
        signal?.removeEventListener('abort', aborted);
        waitingViewers -= 1;
        resolve(outcome);
      };
      waiter.wake = () => finish('picture');
      const aborted = () => finish('aborted');
      const timer = setTimeout(() => finish('timeout'), wait);
      s.waiters.add(waiter);
      waitingViewers += 1;
      if (signal) signal.addEventListener('abort', aborted, { once: true });
    });
  }

  // Everything about the page except the picture, for a viewer. The title and
  // history are read from the page at most METADATA_PERIOD_MS, and never inside
  // the session queue: a viewer must not wait behind an agent's slow navigation
  // to be answered.
  async function refreshMetadata(s) {
    const now = Date.now();
    if (now - s.titleAt < METADATA_PERIOD_MS && now - s.historyAt < METADATA_PERIOD_MS) return;
    s.titleAt = now;
    s.historyAt = now;
    await Promise.all([
      refreshTitle(s),
      historyState(s).then((history) => { s.history = history; })
    ]);
  }

  function describeForViewer(s, extra = {}) {
    return {
      ...describe(s),
      ...s.history,
      width: s.width,
      height: s.height,
      seq: s.frameSeq,
      page: { ...currentPage(s), scrollX: null, scrollY: null, capturedAt: (s.frame && s.frame.at) || null, revision: s.revision },
      ...extra
    };
  }

  function pictureAnswer(s, picture) {
    // A picture is not held back for a title read; the next answer carries it.
    void refreshMetadata(s);
    return describeForViewer(s, {
      changed: true,
      held: true,
      image: picture.data,
      width: picture.width,
      height: picture.height,
      seq: picture.seq,
      page: { ...currentPage(s), width: picture.width, height: picture.height, scrollX: null, scrollY: null, capturedAt: picture.at, revision: s.revision }
    });
  }

  // A picture taken on request, inside the session queue: the viewer's stream
  // is left running. Stopping and restarting it for each capture was tried and
  // is worse: every start costs a burst of five or six pictures in Chrome's
  // first 150 ms. So a page has at most one capture out at a time and, once
  // its stream is running, about one stream picture out for each
  // acknowledgement; and an agent's capture never waits for a viewer's pictures.
  async function takePicture(s) {
    // A page that is still opening has nothing to take a picture of yet: a
    // request that arrives then waits for the page instead of failing.
    let taken = null;
    for (const deadline = Date.now() + OPENING_PAGE_WAIT_MS; !taken; await sleep(OPENING_PAGE_RETRY_MS)) {
      try {
        taken = await capture(s);
      } catch (error) {
        if (!OPENING_PAGE.test(error.message) || Date.now() >= deadline) throw error;
      }
    }
    lastPictureAt = performance.now();
    const size = jpegSize(Buffer.from(taken.data, 'base64')) || { width: s.width, height: s.height };
    s.frameSeq += 1;
    s.frame = { seq: s.frameSeq, data: taken.data, width: size.width, height: size.height, at: new Date().toISOString() };
    wakeViewers(s);
    return s.frame;
  }

  // A picture taken on request. Runs in the session queue, so it never meets a
  // viewport change. This is what an agent's `snapshot` and an old client get.
  async function fullSnapshot(s, options = {}) {
    // CDP screenshot waits for a JS dialog and times out. Keep the last
    // frame, but return the dialog so the human/agent can answer it.
    if (s.pendingDialog) {
      const history = await historyState(s);
      return {
        ...describe(s),
        ...history,
        image: null,
        width: s.width,
        height: s.height,
        seq: s.frameSeq,
        changed: false,
        dialog: s.dialog,
        page: { ...currentPage(s), scrollX: 0, scrollY: 0 }
      };
    }
    // Pane polling captures about once a second. Raising a headed window each
    // time would fight the operator for focus; only do it when windowless.
    if (useHeadless()) await s.page.bringToFront();
    const picture = await takePicture(s);
    await refreshTitle(s);
    // A cheap position read: the full layout signature is only needed when
    // deciding whether a coordinate target is still valid.
    const info = await dom.scrollPosition(s.page);
    return {
      ...describe(s),
      ...(await historyState(s)),
      image: picture.data,
      width: picture.width,
      height: picture.height,
      seq: picture.seq,
      changed: true,
      page: {
        width: picture.width,
        height: picture.height,
        scrollX: info.scrollX,
        scrollY: info.scrollY,
        url: s.page.url(),
        title: s.title || '',
        capturedAt: picture.at,
        revision: s.revision
      },
      ...(options.observation ? { observation: recordObservation(s, { scrollX: info.scrollX, scrollY: info.scrollY, layoutHash: info.hash }) } : {})
    };
  }

  // How long to give Chrome's stream to bring a picture before one is taken.
  // A stream that has not yet sent anything gets its start-up grace, no more.
  function castPatience(s) {
    const cast = s.cast;
    if (!cast) return 0;
    if (cast.healthy) return PICTURE_GRACE_MS;
    return Math.max(0, Math.min(PICTURE_GRACE_MS, CAST_GRACE_MS - (Date.now() - cast.startedAt)));
  }

  async function viewerSnapshot(s, { watch, since, wait, signal }) {
    const live = () => { if (sessions.get(s.id) !== s) deny('Browser pane no longer exists.', 404); };
    live();
    // A pane nobody can see: its title, address and page prompt only. No
    // picture is taken and the stream is not started.
    if (!watch) {
      await refreshMetadata(s);
      return describeForViewer(s, { changed: false, held: false });
    }
    await leaseViewer(s);
    const deadline = Date.now() + wait;
    let held = false;
    for (;;) {
      live();
      if (signal?.aborted) return null;
      if (s.pendingDialog) return describeForViewer(s, { changed: false, held: false, dialog: s.dialog });
      const picture = currentPicture(s);
      const left = deadline - Date.now();
      if (!picture || castBroken(s)) {
        // No picture of the page as it is now: a first look, or the viewport
        // has just changed. Chrome's next one is quicker than a capture and is
        // of the page as it is now, so give it a moment, then take one.
        const patience = castBroken(s) ? 0 : castPatience(s);
        if (left > 0 && patience > 0) {
          const outcome = await waitForPicture(s, Math.min(left, patience), signal);
          if (outcome === 'aborted') return null;
          // No free waiting slot: take a picture now rather than ask the viewer to ask again with none in hand.
          if (outcome !== 'skipped') continue;
        }
        // The all-panes pace holds for a picture taken one at a time too.
        const turn = lastPictureAt + ALL_PICTURES_PERIOD_MS - performance.now();
        if (turn > 0) await sleep(turn);
        return enqueue(s, () => fullSnapshot(s));
      }
      if (since > s.frameSeq) since = -1; // The viewer has a picture of an earlier page.
      if (picture.seq > since) return pictureAnswer(s, picture);
      if (left <= 0) {
        await refreshMetadata(s);
        return describeForViewer(s, { changed: false, held });
      }
      // Do not wait past the moment a stream that has sent nothing would be
      // given up on.
      const grace = s.cast && !s.cast.healthy ? Math.max(0, s.cast.startedAt + CAST_GRACE_MS - Date.now()) : left;
      const outcome = await waitForPicture(s, Math.min(left, grace), signal);
      if (outcome === 'aborted') return null;
      if (outcome === 'skipped') {
        // Every waiting slot is taken (another viewer is holding it): answer
        // now, saying so, and the viewer asks again shortly.
        await refreshMetadata(s);
        return describeForViewer(s, { changed: false, held: false });
      }
      // A picture came, or the wait ran out: look once more, then answer.
      held = true;
    }
  }

  // What a viewer's request asks for, and a way to learn that the viewer went
  // away while it waited. `{}` for every other caller: an agent, or an old
  // client, gets a picture taken for it there and then.
  function viewerRequest(req, res) {
    const watch = req.query.watch;
    if (watch !== '0' && watch !== '1') return {};
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    return {
      viewer: {
        watch: watch === '1',
        since: Math.max(-1, Math.floor(Number(req.query.since) || -1)),
        wait: Math.max(0, Math.min(PICTURE_WAIT_MAX_MS, Number(req.query.wait) || 0))
      },
      signal: controller.signal
    };
  }

  async function snapshotTab(id, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    if (options.viewer) return viewerSnapshot(s, { ...options.viewer, signal: options.signal });
    return enqueue(s, () => fullSnapshot(s, options));
  }

  // Nothing of a page's picture stream outlives the page.
  function settlePictures(s) {
    clearTimeout(s.viewTimer);
    s.viewLease = 0;
    for (const waiter of [...s.waiters]) waiter.wake();
    stopCast(s).catch(() => {});
  }

  /**
   * A named observation: screenshot plus a label describing exactly what the
   * agent is looking at, and optionally the controls with stable refs.
   */
  async function observeTab(id, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    return enqueue(s, async () => {
      let image = null;
      let history = null;
      if (s.pendingDialog) {
        history = await historyState(s);
      } else {
        // Bringing a headed window forward on every poll would fight the operator
      // for focus: the pane poller captures about once a second. Capture works
      // on a background page, so only raise it when there is no window to disturb.
      if (useHeadless()) await s.page.bringToFront();
        image = (await capture(s)).data;
        // An agent's capture is never made to wait for a viewer's pictures,
        // but it is counted against every pane's allowance.
        lastPictureAt = performance.now();
        history = await historyState(s);
      }
      await refreshTitle(s);
      const info = await dom.signature(s.page);
      const observation = recordObservation(s, {
        scrollX: info.scrollX,
        scrollY: info.scrollY,
        layoutHash: info.hash,
        dialog: s.dialog || null
      });
      const payload = {
        ...describe(s),
        ...(history || {}),
        observation,
        width: s.width,
        height: s.height,
        image,
        dialog: s.dialog || null
      };
      if (options.elements) {
        const catalogued = await dom.catalog(s.page, { max: options.max, start: s.nextRef });
        s.nextRef = Math.max(s.nextRef, catalogued.nextRef);
        for (const element of catalogued.elements) rememberRef(s, element, observation.id);
        payload.elements = catalogued.elements.map(redactControl);
        payload.frameCount = catalogued.frameCount;
        payload.truncated = catalogued.elements.length >= Math.max(1, Math.min(500, Number(options.max) || 200));
      }
      return payload;
    });
  }

  async function elementsTab(id, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    return enqueue(s, async () => {
      await refreshTitle(s);
      const info = await dom.signature(s.page);
      const observation = recordObservation(s, {
        scrollX: info.scrollX,
        scrollY: info.scrollY,
        layoutHash: info.hash,
        elementsOnly: true
      });
      const catalogued = await dom.catalog(s.page, { max: options.max, start: s.nextRef });
      s.nextRef = Math.max(s.nextRef, catalogued.nextRef);
      for (const element of catalogued.elements) rememberRef(s, element, observation.id);
      return {
        ...describe(s),
        observation,
        elements: catalogued.elements.map(redactControl),
        frameCount: catalogued.frameCount,
        truncated: catalogued.elements.length >= Math.max(1, Math.min(500, Number(options.max) || 200))
      };
    });
  }

  async function contentTab(id, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    return enqueue(s, async () => {
      const info = await dom.content(s.page, options.limit || 200000);
      await refreshTitle(s);
      return {
        ...describe(s),
        text: info.text,
        totalLength: info.totalLength,
        truncated: info.truncated,
        frameCount: info.frameCount,
        frames: info.frames,
        url: info.url || s.page.url(),
        title: s.title || info.title || ''
      };
    });
  }

  async function navigateTab(id, url) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    return enqueue(s, async () => {
      await s.page.goto(address(url), { waitUntil: 'domcontentloaded', timeout: 20000 });
      // Read the title *after* the navigation. Returning the new address with
      // the previous page's title was the bug reported in the assessment.
      await refreshTitle(s);
      hurryCast(s);
      return describe(s);
    });
  }

  // What is under a coordinate: a select or a date-like input has a value the
  // human UI can offer a native picker for.
  const readControlAt = (p, position) => p.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    if (el.tagName === 'SELECT') {
      return {
        kind: 'select',
        value: el.value,
        options: Array.from(el.options).map((option) => ({ value: option.value, label: option.textContent || option.value }))
      };
    }
    if (el.tagName === 'INPUT' && ['date', 'color', 'time', 'datetime-local', 'month', 'week'].includes(el.type)) {
      return { kind: el.type, value: el.value };
    }
    return null;
  }, position).catch(() => null);

  async function readControlValue(handle) {
    if (!handle) return null;
    try {
      return await handle.evaluate((node) => {
        if (!node || !('value' in node)) return null;
        return {
          tag: node.tagName ? node.tagName.toLowerCase() : '',
          type: String(node.type || ''),
          value: String(node.value == null ? '' : node.value).slice(0, 400)
        };
      });
    } catch (_) { return null; }
  }

  // The body runs inside the session queue so an action cannot interleave with
  // a screenshot or a viewport change on the same page.
  async function performAction(s, action, data = {}) {
    const p = s.page;
    let control = null;
    let target = null;
    let actionStatus = STATUS.completed;
    let message = '';
    let warning = '';
    let handle = null;

    const resolveTarget = async () => {
      if (data.ref) {
        const resolved = await targetFromRef(s, data.ref);
        if (resolved.status !== STATUS.completed) {
          actionStatus = resolved.status;
          message = resolved.message || '';
          return false;
        }
        handle = resolved.handle;
        target = resolved.current && {
          ref: data.ref,
          role: resolved.current.role || resolved.record?.role,
          name: resolved.record?.name || resolved.current.name,
          box: resolved.current.box
        };
        return true;
      }
      return false;
    };

    try {
      switch (action) {
        case 'navigate': await p.goto(address(data.url), { waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'back': await p.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'forward': await p.goForward({ waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'reload': await p.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'click': {
          if (data.ref) {
            if (await resolveTarget()) {
              if (target && target.box && target.box.width === 0) {
                actionStatus = STATUS.failed; message = 'The target has no clickable area.';
              } else {
                await handle.click({ timeout: 10000 });
                control = await readControlValue(handle);
              }
            }
          } else {
            const position = point(s, data);
            if (data.observationId !== undefined && data.observationId !== null) {
              await assertFreshObservation(s, data.observationId);
            } else {
              warning = 'unverified-position';
            }
            await p.mouse.click(position.x, position.y);
            control = await readControlAt(p, position);
          }
          break;
        }
        case 'hover': {
          if (data.ref) {
            // Stay with the reported status when the ref is gone; do not fall
            // through to a coordinate path that was never supplied.
            if (await resolveTarget()) await handle.hover();
          } else if (data.x !== undefined && data.y !== undefined) {
            const position = point(s, data);
            await p.mouse.move(position.x, position.y);
          } else {
            deny('hover needs a ref or x/y coordinates.', 400);
          }
          break;
        }
        case 'drag': {
          if (!(data.fromRef || data.fromX !== undefined) || !(data.toRef || data.toX !== undefined)) {
            deny('drag needs fromRef/toRef or fromX/toX.', 400);
          }
          let from = null;
          let to = null;
          if (data.fromRef) {
            const resolved = await targetFromRef(s, data.fromRef);
            if (resolved.status !== STATUS.completed) { actionStatus = resolved.status; message = resolved.message || ''; break; }
            from = await resolved.handle.boundingBox();
          } else if (data.fromX !== undefined) {
            from = { x: Number(data.fromX), y: Number(data.fromY), width: 0, height: 0 };
          }
          if (data.toRef) {
            const resolved = await targetFromRef(s, data.toRef);
            if (resolved.status !== STATUS.completed) { actionStatus = resolved.status; message = resolved.message || ''; break; }
            to = await resolved.handle.boundingBox();
          } else if (data.toX !== undefined) {
            to = { x: Number(data.toX), y: Number(data.toY), width: 0, height: 0 };
          }
          if (!from || !to) {
            actionStatus = STATUS.failed;
            message = 'A drag target has no visible area to grab.';
            break;
          }
          await p.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
          await p.mouse.down();
          await p.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
          await p.mouse.up();
          target = { from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y } };
          break;
        }
        case 'type': {
          const text = String(data.text || '').slice(0, MAX_ACTION_TEXT);
          if (data.ref) {
            const resolved = await targetFromRef(s, data.ref);
            if (resolved.status !== STATUS.completed) { actionStatus = resolved.status; message = resolved.message || ''; break; }
            handle = resolved.handle;
            const kind = resolved.current ? resolved.current.tag : '';
            if (['button', 'a', 'img', 'iframe', 'select', 'option'].includes(kind)) {
              actionStatus = STATUS.wrongKind;
              message = `Element ${data.ref} is a <${kind}>, not a text field.`;
              break;
            }
            await handle.click({ timeout: 10000 });
            if (data.replace) {
              // Select the field's whole content with the DOM API rather than a
              // platform shortcut, then delete it. Appending without clearing
              // was the reported "clearing did not clear" bug.
              await handle.evaluate((node) => {
                if (node && typeof node.focus === 'function') node.focus();
                if (node && typeof node.select === 'function') { node.select(); return; }
                if (node && typeof node.setSelectionRange === 'function' && typeof node.value === 'string') {
                  node.setSelectionRange(0, node.value.length);
                  return;
                }
                // A contenteditable is a textbox with neither API; select its
                // contents with a Range so Backspace clears all of it.
                if (node && node.isContentEditable) {
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  const selection = window.getSelection();
                  if (selection) { selection.removeAllRanges(); selection.addRange(range); }
                }
              });
              await p.keyboard.press('Backspace');
            }
            await p.keyboard.type(text);
            control = await readControlValue(handle);
            target = { ref: data.ref, role: resolved.current?.role, name: resolved.record?.name };
          } else {
            await p.keyboard.type(text);
          }
          break;
        }
        case 'key':
          if (Array.isArray(data.keys)) {
            for (const spec of data.keys.slice(0, 32)) await pressCombo(p, spec);
          } else {
            await pressCombo(p, data.key);
          }
          break;
        case 'scroll': {
          if (data.pointer) {
            // The human viewer's wheel gesture keeps the old pointer-targeted
            // behaviour, so a list or iframe under the cursor scrolls itself.
            const deltaX = Math.max(-1500, Math.min(1500, Number(data.deltaX ?? data.dx) || 0));
            const deltaY = Math.max(-1500, Math.min(1500, Number(data.deltaY ?? data.dy) || 0));
            await p.mouse.wheel({ deltaX, deltaY });
            target = { scroller: 'pointer' };
          } else if (data.ref || data.selector) {
            const scrolled = await dom.scroll(p, {
              marker: data.ref,
              selector: data.selector,
              dx: Math.max(-1500, Math.min(1500, Number(data.deltaX ?? data.dx) || 0)),
              dy: Math.max(-1500, Math.min(1500, Number(data.deltaY ?? data.dy) || 0))
            });
            if (!scrolled.found) {
              actionStatus = scrolled.reason === 'missing' ? STATUS.missing : STATUS.failed;
              message = scrolled.reason === 'missing'
                ? 'The area to scroll was not found.'
                : `The area could not be scrolled: ${scrolled.error || scrolled.reason}`;
            }
            target = { scroller: scrolled.scroller || null, moved: Boolean(scrolled.moved) };
          } else {
            const deltaX = Math.max(-1500, Math.min(1500, Number(data.deltaX ?? data.dx) || 0));
            const deltaY = Math.max(-1500, Math.min(1500, Number(data.deltaY ?? data.dy) || 0));
            if (data.observationId !== undefined && data.observationId !== null) {
              await assertFreshObservation(s, data.observationId);
            }
            // Scroll the page itself, not wherever the invisible pointer last
            // happened to rest.
            await p.mainFrame().evaluate(({ dx, dy }) => {
              const scroller = document.scrollingElement || document.documentElement;
              scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
            }, { dx: deltaX, dy: deltaY });
            const info = await dom.scrollPosition(p);
            target = { scroller: 'page', scrollX: info.scrollX, scrollY: info.scrollY };
          }
          break;
        }
        case 'select':
        case 'setValue':
        case 'selectAt':
        case 'setValueAt': {
          if (data.ref) {
            const resolved = await targetFromRef(s, data.ref);
            if (resolved.status !== STATUS.completed) { actionStatus = resolved.status; message = resolved.message || ''; break; }
            handle = resolved.handle;
            const applied = await handle.evaluate((node, value) => {
              if (!node || !('value' in node)) return { ok: false, reason: 'not-a-control' };
              const setter = Object.getOwnPropertyDescriptor(
                node.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype,
                'value'
              );
              // A framework-controlled input ignores a plain assignment; use the
              // native setter so its own change handling sees the update.
              if (node.tagName === 'SELECT') node.value = String(value ?? '');
              else if (setter && setter.set) setter.set.call(node, String(value ?? ''));
              else node.value = String(value ?? '');
              node.dispatchEvent(new Event('input', { bubbles: true }));
              node.dispatchEvent(new Event('change', { bubbles: true }));
              return {
                ok: true,
                value: String(node.value ?? ''),
                // The field's type travels with its value so the server can
                // tell a password field before the value goes any further.
                type: node.tagName === 'INPUT' ? String(node.type || '').toLowerCase() : ''
              };
            }, data.value);
            if (!applied.ok) { actionStatus = STATUS.wrongKind; message = 'That element does not hold a value.'; break; }
            control = { value: applied.value, type: applied.type };
          } else {
            const position = data.x !== undefined ? point(s, data) : null;
            if (!position) deny('select needs a ref or x/y coordinates.', 400);
            if (data.observationId !== undefined && data.observationId !== null) {
              await assertFreshObservation(s, data.observationId);
            }
            control = await p.evaluate(({ x, y, value }) => {
              const el = document.elementFromPoint(x, y);
              if (!el || (el.tagName !== 'SELECT' && el.tagName !== 'INPUT')) return null;
              el.value = String(value ?? '');
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              if (el.tagName === 'SELECT') {
                return {
                  kind: 'select',
                  value: el.value,
                  options: Array.from(el.options).map((option) => ({ value: option.value, label: option.textContent || option.value }))
                };
              }
              return { kind: el.type, value: el.value };
            }, { ...position, value: data.value });
            if (!control) { actionStatus = STATUS.missing; message = 'No select or input at that position.'; }
          }
          break;
        }
        default: deny('Unknown browser action.', 400);
      }
    } catch (error) {
      if (error.status === 409) throw error;
      actionStatus = STATUS.failed;
      message = error.message || String(error);
    }

    await refreshTitle(s);
    let focus = null;
    try { focus = await dom.focusInfo(p); } catch (_) { focus = null; }
    const described = describe(s);
    const payload = result(actionStatus, {
      ...described,
      // A completed action whose effect the page has not reported yet is
      // honestly labelled unconfirmed rather than assumed to have worked.
      message: message || undefined,
      warning: warning || undefined,
      target: target || undefined,
      // These two are every value a page reports about a control in an action
      // (a click or typing reading the field back, and the focused element).
      control: redactControl(control),
      focused: redactControl(focus),
      observationId: s.lastObservationId || null
    });
    return payload;
  }

  function actionTab(id, action, data = {}, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    return enqueue(s, () => {
      // An action can wait behind a slow navigation or capture. Re-check the
      // caller's grant inside the queue so a revoked token cannot execute a
      // side effect it was authorized for moments earlier.
      if (typeof options.authorize === 'function') options.authorize();
      return performAction(s, action, data).then((outcome) => {
        // The picture being held back is from before the action.
        hurryCast(s);
        return outcome;
      });
    });
  }

  async function waitTab(id, conditions = {}, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    const timeout = Math.max(100, Math.min(120000, Number(conditions.timeout) || 30000));
    const hasUrl = typeof conditions.url === 'string' && conditions.url;
    const hasText = typeof conditions.text === 'string' && conditions.text;
    const hasSelector = typeof conditions.selector === 'string' && conditions.selector;
    const hasValue = typeof conditions.value === 'string' && conditions.ref;
    const hasTitle = typeof conditions.title === 'string' && conditions.title;
    if (!hasUrl && !hasText && !hasSelector && !hasValue && !hasTitle) {
      deny('Provide url, title, text, selector, or value with ref.', 400);
    }
    if (hasValue) {
      // A password field's value never leaves the page, so it cannot be a
      // condition either: a match would confirm a guess of the value.
      const probe = await dom.resolveRef(s.page, conditions.ref);
      const type = probe
        ? await probe.evaluate((node) => String((node && node.type) || '').toLowerCase()).catch(() => '')
        : '';
      if (probe) await probe.dispose().catch(() => {});
      if (type === 'password') {
        deny("A password field's value never leaves the page, so it cannot be waited on. Wait on a selector or on page text instead.", 400);
      }
    }
    const started = Date.now();
    const check = async () => {
      const url = (() => { try { return s.page.url(); } catch (_) { return ''; } })();
      // A literal, not a regular expression: an untrusted pattern tested on the
      // event loop can stall every request through catastrophic backtracking.
      if (hasUrl && url.includes(conditions.url)) return { matched: true, reason: 'url' };
      if (hasTitle) {
        const title = await s.page.title().catch(() => '');
        if (title.includes(conditions.title)) return { matched: true, reason: 'title' };
      }
      if (hasSelector) {
        for (const frame of s.page.frames()) {
          let found = false;
          try { found = await frame.evaluate((sel) => Boolean(document.querySelector(sel)), conditions.selector); }
          catch (_) { found = false; }
          if (found) return { matched: true, reason: 'selector' };
        }
      }
      if (hasText) {
        const info = await dom.content(s.page, 2000000);
        if (info.text.includes(conditions.text)) return { matched: true, reason: 'text' };
      }
      if (hasValue) {
        const handle = await dom.resolveRef(s.page, conditions.ref);
        if (handle) {
          // Re-checked on every pass: a field that became a password field
          // after the wait started is never compared.
          const value = await handle.evaluate((node) => (node && 'value' in node && String(node.type || '').toLowerCase() !== 'password' ? String(node.value) : null))
            .catch(() => null);
          if (value === conditions.value) return { matched: true, reason: 'value' };
        }
      }
      return null;
    };
    let outcome = null;
    for (;;) {
      // A caller that lost the right to read this page while waiting is told
      // so by the caller's own check rather than left waiting for an answer.
      if (typeof options.interrupted === 'function' && options.interrupted()) {
        return {
          ok: false,
          status: STATUS.unconfirmed,
          matched: false,
          reason: 'interrupted',
          elapsedMs: Date.now() - started,
          url: s.page.url(),
          title: s.title || '',
          observationId: s.lastObservationId || null
        };
      }
      outcome = await check().catch(() => null);
      if (outcome) break;
      if (Date.now() - started >= timeout) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await refreshTitle(s);
    const info = await dom.signature(s.page);
    return {
      ok: Boolean(outcome),
      status: outcome ? STATUS.completed : STATUS.unconfirmed,
      matched: Boolean(outcome),
      reason: outcome ? outcome.reason : 'timeout',
      elapsedMs: Date.now() - started,
      url: s.page.url(),
      title: s.title || '',
      scrollX: info.scrollX,
      scrollY: info.scrollY,
      observationId: s.lastObservationId || null
    };
  }

  async function sizingTab(id, mode, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    if (!['fit', 'fixed'].includes(mode)) deny('Sizing mode must be fit or fixed.', 400);
    return enqueue(s, async () => {
      if (mode === 'fixed') {
        s.sizing = 'fixed';
        s.fixedWidth = Math.max(320, Math.min(1920, Math.round(Number(options.width) || s.width)));
        s.fixedHeight = Math.max(240, Math.min(1200, Math.round(Number(options.height) || s.height)));
        s.width = s.fixedWidth;
        s.height = s.fixedHeight;
        await s.page.setViewport({ width: s.width, height: s.height });
        // A viewer waiting for a picture now needs one of the new size.
        wakeViewers(s);
      } else {
        s.sizing = 'fit';
      }
      return { sizing: s.sizing, width: s.width, height: s.height };
    });
  }

  async function closeTabInternal(id) {
    const s = sessions.get(id);
    if (!s) return false;
    clearTimeout(s.dialogTimer);
    // Save before the context dies: closing the context is what discards the
    // isolated context's cookies, and every close path comes through here.
    if (s.saveTimer) clearTimeout(s.saveTimer);
    if (s.kind === 'agent') await saveAgentSession(s);
    sessions.delete(id);
    settlePictures(s);
    await s.context.close();
    return true;
  }

  function getTab(id) { return sessions.get(id) || null; }

  // A pane workspace browser keeps its record in step with the pane's grant,
  // so what a snapshot says about a session is what the pane's routes enforce.
  function grantTab(id, permission) {
    const s = sessions.get(id);
    if (s && ['private', 'view', 'control'].includes(permission)) s.permission = permission;
    return s ? s.permission : null;
  }

  async function setViewportTab(id, width, height, options = {}) {
    const s = sessions.get(id);
    if (!s) deny('Browser pane no longer exists.', 404);
    return enqueue(s, async () => {
      // Fixed-size mode: the owner resizing their viewer must not rearrange the
      // page. Only an explicit (force) request changes a locked viewport.
      if (s.sizing === 'fixed' && !options.force) {
        return { width: s.width, height: s.height, sizing: s.sizing, ignored: true };
      }
      s.width = Math.max(320, Math.min(1920, Math.round(Number(width) || 1280)));
      s.height = Math.max(240, Math.min(1200, Math.round(Number(height) || 800)));
      await s.page.setViewport({ width: s.width, height: s.height });
      // A viewer waiting for a picture now needs one of the new size.
      wakeViewers(s);
      return { width: s.width, height: s.height, sizing: s.sizing };
    });
  }

  // ── Routes ────────────────────────────────────────────────────────────────

  // The single-browser workspace's owner key is guarded exactly like the pane
  // workspace's: the same proof, the same refusals, in one place.
  app.get('/api/browser/bootstrap', route(async (req, res) => {
    const refused = ownerPageRefusal(req);
    if (refused) deny(refused.body.error, refused.status, refused.body);
    res.json({ key: humanKey });
  }));

  app.get('/api/browser', route(async (req, res) => {
    if (!human(req)) deny('Workspace access required.');
    res.json([...sessions.values()].filter((s) => !s.internal).map(describe));
  }));

  app.post('/api/browser', route(async (req, res) => {
    if (!human(req)) deny('Only the owner can create browser tabs.');
    if (sessions.size + opening >= MAX_BROWSER_TABS) deny('Close a tab before opening another.', 409);
    opening++;
    let context;
    let s;
    try {
      context = await (await engine()).createBrowserContext();
      const page = await context.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      const kind = req.body.kind === 'agent' ? 'agent' : 'human';
      const restoredCookieValues = kind === 'agent' ? await restoreAgentSession(page) : new Map();
      s = initSession({
        id: crypto.randomUUID(),
        token: crypto.randomBytes(32).toString('hex'),
        page,
        context,
        kind,
        width: 1280,
        height: 800,
        permission: kind === 'agent' ? 'control' : 'private'
      });
      s.restoredCookieValues = restoredCookieValues;
      wireSession(s);
      sessions.set(s.id, s);
      page.once('close', () => sessions.delete(s.id));
      res.json(describe(s));
    } catch (error) {
      if (s) sessions.delete(s.id);
      if (context) await context.close().catch(() => {});
      throw error;
    } finally { opening--; }
  }));

  app.post('/api/browser/:id/permission', route(async (req, res) => {
    if (!human(req)) deny('Only the owner can change sharing.');
    const s = session(req);
    if (!['private', 'view', 'control'].includes(req.body.permission)) deny('Unknown sharing permission.', 400);
    s.permission = req.body.permission;
    s.token = crypto.randomBytes(32).toString('hex'); // Revoke every previous capability.
    res.json(describe(s));
  }));

  app.get('/api/browser/:id/access', route(async (req, res) => {
    if (!human(req)) deny('Only the owner can reveal access.');
    const s = session(req);
    if (s.permission === 'private') deny('Choose View or Control before sharing.');
    res.json({ id: s.id, token: s.token, permission: s.permission, endpoint: '/api/browser/' + s.id });
  }));

  app.get('/api/browser/:id/snapshot', route(async (req, res) => {
    session(req); // Permission check before the expensive capture.
    const snapshot = await snapshotTab(req.params.id, viewerRequest(req, res));
    if (!snapshot) return; // The viewer went away while its request waited.
    session(req); // Recheck grants after asynchronous work.
    res.json(snapshot);
  }));

  app.get('/api/browser/:id/observe', route(async (req, res) => {
    session(req);
    const observed = await observeTab(req.params.id, {
      elements: req.query.elements === '1' || req.query.elements === 'true',
      max: req.query.max
    });
    session(req);
    res.json(observed);
  }));

  app.get('/api/browser/:id/elements', route(async (req, res) => {
    session(req);
    const catalogued = await elementsTab(req.params.id, { max: req.query.max });
    session(req);
    res.json(catalogued);
  }));

  app.post('/api/browser/:id/viewport', route(async (req, res) => {
    if (!human(req)) deny('Only the owner can resize the viewer.');
    session(req);
    const size = await setViewportTab(req.params.id, req.body.width, req.body.height, { force: req.body.force === true });
    res.json(size);
  }));

  app.post('/api/browser/:id/sizing', route(async (req, res) => {
    session(req, true);
    res.json(await sizingTab(req.params.id, req.body.mode, req.body));
  }));

  app.get('/api/browser/:id/content', route(async (req, res) => {
    session(req);
    const info = await contentTab(req.params.id, { limit: req.query.limit });
    session(req);
    res.json(info);
  }));

  app.post('/api/browser/:id/action', route(async (req, res) => {
    session(req, true);
    const outcome = await actionTab(req.params.id, req.body.action, req.body, {
      authorize: () => session(req, true)
    });
    session(req); // Recheck grants after asynchronous work.
    res.status(outcome.httpStatus || 200).json(outcome);
  }));

  app.post('/api/browser/:id/wait', route(async (req, res) => {
    session(req);
    res.json(await waitTab(req.params.id, req.body || {}));
  }));

  app.post('/api/browser/:id/dialog', route(async (req, res) => {
    if (!human(req)) deny('Only the owner can answer a page dialog.');
    const s = session(req);
    res.json(await respondDialog(s.id, req.body.action, req.body.text));
  }));

  app.delete('/api/browser/:id', route(async (req, res) => {
    if (!human(req)) deny('Only the owner can close tabs.');
    const s = session(req);
    await closeTabInternal(s.id);
    res.json({ closed: true });
  }));

  const closeAll = async () => {
    for (const s of sessions.values()) {
      if (s.kind === 'agent') await saveAgentSession(s);
    }
    for (const s of sessions.values()) settlePictures(s);
    sessions.clear();
    if (browserPromise) await (await browserPromise).close();
  };

  return {
    closeAll,
    create: createTab,
    snapshot: snapshotTab,
    viewerRequest,
    observe: observeTab,
    elements: elementsTab,
    content: contentTab,
    navigate: navigateTab,
    action: actionTab,
    wait: waitTab,
    sizing: sizingTab,
    close: closeTabInternal,
    get: getTab,
    grant: grantTab,
    setViewport: setViewportTab,
    respondDialog,
    describe,
    engineStatus,
    STATUS
  };
}

module.exports = { installBrowserWorkspace, pidAlive };
