/**
 * Window title reflects shell cwd and the running version.
 *
 * The server sends cwd via the ready/footer metadata. We update document.title
 * to "Townmouse <version> — ~/path" whenever either changes.
 */
import { currentVersion } from './app-version.mjs';

export function init(T1) {
  function basename(path) {
    if (!path) return '';
    // Normalize to a user-friendly tilde path if under $HOME.
    const home = (typeof process !== 'undefined' && process.env?.HOME) || '';
    let p = path.replace(/\/$/, '') || '/';
    if (home && p.startsWith(home)) p = '~' + p.slice(home.length);
    // Strip the trailing segment from the footer text if it includes command info.
    return p.split('/').pop() || p;
  }

  function parseCwd(text) {
    if (!text) return null;
    // Footer formats: "command · cwd" or "Resumed · cwd" or "Process exited · ..."
    const parts = text.split('·').map((s) => s.trim());
    if (parts.length >= 2 && !text.includes('exited')) return parts[parts.length - 1];
    return null;
  }

  function update() {
    const footer = document.getElementById('footerMeta')?.textContent || '';
    const cwd = parseCwd(footer);
    // The version rides in the title, so the window itself says what is running.
    const version = currentVersion();
    const name = version ? `Townmouse ${version}` : 'Townmouse';
    if (cwd) document.title = `${name} — ${basename(cwd)}`;
    else if (version) document.title = name;
  }

  const footerEl = document.getElementById('footerMeta');
  if (footerEl) {
    const mo = new MutationObserver(update);
    mo.observe(footerEl, { childList: true });
  }
  document.addEventListener('townmouse:version', update);
  update();

  window.__terminalOneWindowTitle = { update, parseCwd, basename };
}
