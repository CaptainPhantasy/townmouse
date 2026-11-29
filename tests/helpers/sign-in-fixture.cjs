'use strict';

/*
 * A sign-in page with a password field, and the audit that proves no route
 * brings a password value back. Shared by the password-results test and the
 * pane-access tests, so the two cannot drift apart.
 *
 * The page never shows the password itself. "Sign in" prints a digest of what
 * the field holds, so a test can prove the field was filled without any
 * response having carried the value.
 */

const http = require('http');
const crypto = require('crypto');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// The page's own starting password.
const PAGE_PASSWORD = 'hunter2';

const SIGN_IN_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Sign in</title></head>
<body>
<h1>Sign in</h1>
<label>User name <input id="user" aria-label="User name" autocomplete="off"></label>
<label>Password <input id="pass" type="password" aria-label="Password" value="${PAGE_PASSWORD}" autocomplete="off"></label>
<button id="go">Sign in</button>
<p id="out">not submitted</p>
<script>
document.getElementById('go').addEventListener('click', async () => {
  const bytes = new TextEncoder().encode(document.getElementById('pass').value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  document.getElementById('out').textContent = 'digest ' + Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
});
</script>
</body></html>`;

// /slow answers the same page after a pause, to hold a browser pane's queue.
function startSignInFixture(port) {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (/^\/slow/.test(req.url || '')) {
      const timer = setTimeout(() => res.end(SIGN_IN_PAGE), 5000);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    res.end(SIGN_IN_PAGE);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function ensure(condition, message, detail) {
  if (condition) return;
  let shown = detail;
  try { shown = JSON.stringify(detail); } catch (_) { shown = String(detail); }
  throw new Error(`${message} | ${String(shown).slice(0, 400)}`);
}

/**
 * Reads and drives the password field through every pane route that returns
 * something a page reported, and throws on the first response that carries a
 * password value. `call(method, route, body)` answers { status, data, text }
 * on the pane routes under /api/panes. Returns how many responses were read.
 */
async function passwordAudit(call, paneId, label) {
  const bodies = [];
  const elements = await call('GET', `/panes/${paneId}/browser/elements`);
  ensure(elements.status === 200, `${label}: elements failed`, elements.status);
  bodies.push(['elements', elements.text]);
  const byTag = (name, tag) => elements.data.elements.find((element) => element.name === name && element.tag === tag);
  const password = byTag('Password', 'input');
  ensure(password && password.type === 'password', `${label}: the password field should be catalogued with its type`, elements.data.elements.map((element) => `${element.tag}:${element.name}`));
  ensure(password.value === null && password.redacted === true, `${label}: the catalog should redact the password field`, password);

  const observe = await call('GET', `/panes/${paneId}/browser/observe?elements=1`);
  bodies.push(['observe', observe.text]);
  ensure(observe.status === 200, `${label}: observe failed`, observe.status);
  const content = await call('GET', `/panes/${paneId}/browser/content`);
  bodies.push(['content', content.text]);
  ensure(content.status === 200, `${label}: content failed`, content.status);
  const snapshot = await call('GET', `/panes/${paneId}/browser/snapshot`);
  bodies.push(['snapshot', snapshot.text]);
  ensure(snapshot.status === 200, `${label}: snapshot failed`, snapshot.status);

  const go = byTag('Sign in', 'button');
  const ref = password.ref;
  const box = password.box;
  const center = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  const redacted = (result, what) => ensure(result.data.control && result.data.control.redacted === true && result.data.control.value === null,
    `${label}: ${what} should come back redacted`, result.data.control);
  const nested = (result, what) => ensure(!result.data.action.control || (result.data.action.control.redacted === true && result.data.action.control.value === null),
    `${label}: the nested control of ${what} should be redacted too`, result.data.action);

  const click = await call('POST', `/panes/${paneId}/browser/action`, { action: 'click', ref });
  bodies.push(['click', click.text]);
  ensure(click.status === 200, `${label}: click into the password field failed`, click.data);
  redacted(click, 'a click into the password field');
  nested(click, 'a click');

  const typedSecret = `typed-${crypto.randomBytes(6).toString('hex')}`;
  const typed = await call('POST', `/panes/${paneId}/browser/action`, { action: 'type', ref, text: typedSecret, replace: true });
  bodies.push(['type', typed.text]);
  ensure(typed.status === 200 && typed.data.action.status === 'completed', `${label}: typing into the password field failed`, typed.data && typed.data.action);
  redacted(typed, 'a typed password');

  const setSecret = `set-${crypto.randomBytes(6).toString('hex')}`;
  const set = await call('POST', `/panes/${paneId}/browser/action`, { action: 'setValue', ref, value: setSecret });
  bodies.push(['setValue', set.text]);
  ensure(set.status === 200, `${label}: setValue into the password field failed`, set.data);
  redacted(set, 'a set password');

  const select = await call('POST', `/panes/${paneId}/browser/action`, { action: 'select', ref, value: setSecret });
  bodies.push(['select', select.text]);
  ensure(select.status === 200, `${label}: select into the password field failed`, select.data);
  redacted(select, 'a password set by select');

  const atSecret = `at-${crypto.randomBytes(6).toString('hex')}`;
  const setAt = await call('POST', `/panes/${paneId}/browser/action`, { action: 'setValueAt', ...center, value: atSecret });
  bodies.push(['setValueAt', setAt.text]);
  ensure(setAt.status === 200, `${label}: setValueAt into the password field failed`, setAt.data);
  redacted(setAt, 'a password set by position');

  const guess = await call('POST', `/panes/${paneId}/browser/wait`, { ref, value: atSecret, timeout: 800 });
  bodies.push(['wait', guess.text]);
  ensure(guess.status === 400 && /password/i.test(guess.data.error || ''), `${label}: waiting on a password's value should be refused`, guess.data);
  ensure(guess.data.matched !== true, `${label}: a right guess must not be confirmed`, guess.data);

  // The field still fills: the page prints a digest of exactly what was set.
  const submit = await call('POST', `/panes/${paneId}/browser/action`, { action: 'click', ref: go.ref });
  bodies.push(['submit', submit.text]);
  await sleep(900);
  const after = await call('GET', `/panes/${paneId}/browser/content`);
  bodies.push(['content after', after.text]);
  const printed = String(after.data.text).match(/digest [0-9a-f]*|not submitted/);
  ensure(String(after.data.text).includes(`digest ${sha256(atSecret)}`), `${label}: the password field did not hold what was set`, printed);

  // A second catalog after typing: the password is still withheld and an
  // ordinary field beside it still reports its value.
  const again = await call('GET', `/panes/${paneId}/browser/elements`);
  bodies.push(['elements after', again.text]);
  const afterPassword = again.data.elements.find((element) => element.name === 'Password' && element.tag === 'input');
  const afterUser = again.data.elements.find((element) => element.name === 'User name' && element.tag === 'input');
  ensure(afterPassword && afterPassword.value === null && afterPassword.redacted === true, `${label}: the catalog after typing should still redact`, afterPassword);
  ensure(afterUser && typeof afterUser.value === 'string' && !afterUser.redacted, `${label}: an ordinary field must keep reporting its value`, afterUser);

  for (const secret of [PAGE_PASSWORD, typedSecret, setSecret, atSecret]) {
    const carrier = bodies.find(([, text]) => text.includes(secret));
    ensure(!carrier, `${label}: the value "${secret.slice(0, 6)}…" came back from ${carrier && carrier[0]}`, carrier && carrier[1].slice(0, 200));
  }
  return bodies.length;
}

module.exports = { PAGE_PASSWORD, SIGN_IN_PAGE, startSignInFixture, passwordAudit, ensure, sha256, sleep };
