/**
 * Session row: one chip per shell in the terminal header.
 *
 * The list of shells belongs to the server. public/index.html keeps a copy of
 * it and announces changes as `t1:sessions-change`; this module only draws it.
 *
 * One button per live session, named as the server names it, with the current
 * one marked; a close control on each; and the + that starts another.
 * Activating a chip switches to that shell and can never start a new one.
 * Closing asks first, in the app's own confirmation (workspace.mjs). The
 * chips are plain buttons with a pressed state, so they are reachable by
 * keyboard; Left and Right move between them.
 *
 * It keeps no list of its own. An earlier version remembered session names in
 * localStorage, under two different keys per session, so the row showed chips
 * for shells that had ended and lost the rest after five.
 */

const ICONS = {
  close: 'M6 6l12 12M18 6L6 18',
  plus: 'M12 5v14M5 12h14'
};
const icon = (name) => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICONS[name] + '"/></svg>';

export function init(T1) {
  const header = document.querySelector('.terminal-header');
  if (!header) return;

  T1.ui.addStyle(`
    .t1session-tabs {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-left: 4px;
      flex: 0 1 auto;
      min-width: 0;
    }
    .t1session-strip {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 0 1 auto;
      min-width: 0;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: none;
      scroll-behavior: smooth;
      /* Keep the current chip clear of the fade when it is scrolled into view. */
      scroll-padding-inline: 20px;
    }
    .t1session-strip::-webkit-scrollbar { display: none; }
    .t1session-chip {
      display: inline-flex;
      align-items: center;
      flex: 0 0 auto;
      min-height: 44px;
      border: 1px solid transparent;
      border-radius: 4px;
      color: var(--ui-muted);
      transition: background-color 200ms, border-color 200ms, color 200ms;
    }
    .t1session-chip.active { color: var(--ui-fg); border-color: var(--ui-accent); }
    .t1session-tab {
      display: inline-flex;
      align-items: center;
      min-width: 0;
      max-width: 180px;
      padding: 3px 8px;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      font-size: 11px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      cursor: pointer;
    }
    .t1session-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      width: 28px;
      min-height: 44px;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--ui-muted);
      cursor: pointer;
    }
    .t1session-close svg { width: 14px; height: 14px; }
    .t1session-close:hover { color: var(--ui-fg); }
    .t1session-new {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      min-width: 44px;
      min-height: 44px;
      padding: 0;
      line-height: 1;
    }
    .t1session-new svg { width: 18px; height: 18px; }
    @media (pointer: coarse) {
      .t1session-close { width: 44px; }
    }
    /* Where the row holds more chips than it can show, that edge fades, so a
       chip cut at the edge reads as "more this way" rather than as a fault. */
    .t1session-strip.more-left {
      -webkit-mask-image: linear-gradient(to right, transparent, #000 20px);
      mask-image: linear-gradient(to right, transparent, #000 20px);
    }
    .t1session-strip.more-right {
      -webkit-mask-image: linear-gradient(to left, transparent, #000 20px);
      mask-image: linear-gradient(to left, transparent, #000 20px);
    }
    .t1session-strip.more-left.more-right {
      -webkit-mask-image: linear-gradient(to right, transparent, #000 20px), linear-gradient(to left, transparent, #000 20px);
      mask-image: linear-gradient(to right, transparent, #000 20px), linear-gradient(to left, transparent, #000 20px);
      -webkit-mask-composite: source-in;
      mask-composite: intersect;
    }
    @media (prefers-reduced-motion: reduce) {
      .t1session-strip { scroll-behavior: auto; }
      .t1session-chip { transition: none; }
    }
  `);

  const tabsEl = document.createElement('div');
  tabsEl.className = 't1session-tabs';
  tabsEl.id = 't1session-tabs';
  const strip = document.createElement('div');
  strip.className = 't1session-strip';
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Shell sessions');
  const plus = document.createElement('button');
  plus.type = 'button';
  plus.className = 't1session-new';
  plus.id = 't1session-new';
  plus.setAttribute('aria-label', 'New terminal session');
  plus.title = 'New terminal session';
  plus.innerHTML = icon('plus');
  // At the session limit this opens the Sessions list instead of starting one.
  plus.addEventListener('click', () => window.__terminalOne?.requestNewSession?.());
  tabsEl.append(strip, plus);
  // The row sits between the title and the session pill.
  const title = header.querySelector('.terminal-title');
  title?.parentNode?.insertBefore(tabsEl, title.nextSibling);

  function makeChip(session) {
    const chip = document.createElement('div');
    chip.className = 't1session-chip';
    chip.dataset.sessionId = session.id;
    chip.setAttribute('role', 'presentation');
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 't1session-tab';
    tab.setAttribute('aria-pressed', 'false');
    tab.addEventListener('click', () => window.__terminalOne?.switchSession?.(session.id));
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 't1session-close';
    close.innerHTML = icon('close');
    close.addEventListener('click', () => window.__terminalOne?.requestClose?.(session.id));
    chip.append(tab, close);
    return chip;
  }

  let signature = '';
  function render() {
    const api = window.__terminalOne;
    if (!api) return;
    const sessions = api.sessions?.() || [];
    const currentId = api.sessionView?.().current?.id || '';
    const next = sessions
      .map((session) => `${session.id}\u0000${session.name}\u0000${session.id === currentId ? 1 : 0}`)
      .join('\u0001');
    if (next === signature) return;
    signature = next;
    const kept = new Map([...strip.querySelectorAll('.t1session-chip')].map((chip) => [chip.dataset.sessionId, chip]));
    const hasCurrent = sessions.some((session) => session.id === currentId);
    sessions.forEach((session, index) => {
      let chip = kept.get(session.id);
      if (!chip) {
        chip = makeChip(session);
      } else {
        kept.delete(session.id);
      }
      const tab = chip.firstElementChild;
      const close = chip.lastElementChild;
      const current = session.id === currentId;
      chip.classList.toggle('active', current);
      tab.classList.toggle('active', current);
      tab.setAttribute('aria-pressed', String(current));
      // One stop in the Tab order: the current chip, else the first.
      tab.tabIndex = current || (!hasCurrent && index === 0) ? 0 : -1;
      tab.textContent = session.name;
      // The tooltip says what a click does: nothing about a chip is left to
      // the shape of the pointer alone.
      const where = session.cwd ? ` · ${session.cwd}` : '';
      tab.title = current ? `${session.name}${where} · current shell` : `Switch to ${session.name}${where}`;
      close.setAttribute('aria-label', `Close ${session.name}`);
      close.title = `Close ${session.name}`;
      strip.append(chip);
    });
    for (const stale of kept.values()) stale.remove();
    keepCurrentVisible();
    showEdges();
  }

  // The person must always see which shell is current, including when the row
  // gets narrower (a dock or a browser pane opens) without the list changing.
  function keepCurrentVisible() {
    const current = strip.querySelector('.t1session-chip.active');
    if (current && strip.scrollWidth > strip.clientWidth + 1) {
      current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  // Fade the edges that hide chips (see the style above).
  function showEdges() {
    strip.classList.toggle('more-left', strip.scrollLeft > 1);
    strip.classList.toggle('more-right', strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1);
  }
  const rowSettled = () => requestAnimationFrame(() => { keepCurrentVisible(); showEdges(); });
  strip.addEventListener('scroll', showEdges, { passive: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(rowSettled).observe(strip);
  window.addEventListener('resize', rowSettled);
  // A dock closing or opening can leave the row wide for a single layout and
  // narrow again in the same frame, which resets its scroll place without any
  // change of size for a resize observer to report. Watch the docks instead.
  new MutationObserver(rowSettled)
    .observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });

  strip.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...strip.querySelectorAll('.t1session-tab')];
    const at = tabs.indexOf(document.activeElement);
    if (at < 0 || !tabs.length) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? tabs.length - 1
        : (at + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].focus();
  });

  window.addEventListener('t1:sessions-change', render);
  window.addEventListener('t1:session-ready', render);
  render();
}
