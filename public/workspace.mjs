import { createViewedWatch, createPictureLoop } from '/browser-picture.mjs';

const icons = {
  terminal: 'M4 5l6 7-6 7M13 19h7',
  browser: 'M3 7h18M7 4v3M3 4h18v16H3z',
  agent: 'M8 4h8v4h4v12H4V8h4zM8 12h1m6 0h1M9 16h6',
  tools: 'M4 7h16M4 17h16M8 4v6M16 14v6',
  plus: 'M12 5v14M5 12h14',
  cursor: 'M5 3l14 9-6 .8 3.5 6.2-2.6 1.6-3.5-6.3L5 20z',
  share: 'M12 3v12M8 7l4-4 4 4M5 14v6h14v-6',
  hide: 'M3 12s3.6-6 9-6 9 6 9 6-3.6 6-9 6-9-6-9-6zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  chevron: 'M6 9l6 6 6-6',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  collapse: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5',
  settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 12h2m12 0h2M12 4v2m0 12v2M6.3 6.3l1.4 1.4m8.6 8.6 1.4 1.4M17.7 6.3l-1.4 1.4M7.7 16.3l-1.4 1.4',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5',
  close: 'M6 6l12 12M18 6L6 18',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2',
  search: 'M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM15 15l5 5',
  mic: 'M12 4a3 3 0 0 0-3 3v4a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8',
  download: 'M12 4v10M8 10l4 4 4-4M4 19h16',
  clipboard: 'M8 5h8v14H8zM9 5V3h6v2',
  copy: 'M8 8h10v12H8zM6 16H4V4h10v2',
  select: 'M4 4h6M4 10h4M4 16h6M14 4h6M16 10h4M14 16h6',
  snippets: 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h5',
  wake: 'M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  fullscreen: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
  sync: 'M4 12a8 8 0 0 1 14-5M20 12a8 8 0 0 1-14 5M18 3v4h-4M6 21v-4h4',
  dot: 'M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  session: 'M4 5h16v14H4zM8 5v14M12 9h4M12 13h4',
  edit: 'M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z',
  split: 'M4 4h16v16H4zM12 4v16M8 8h1m-1 4h1m-1 4h1'
};
const icon = (name) => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[name] + '"/></svg>';
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));

const TOOL_META = {
  Recent: { icon: 'clock', desc: 'Reopen a recent command' },
  Search: { icon: 'search', desc: 'Search scrollback' },
  Voice: { icon: 'mic', desc: 'Dictate into the terminal' },
  Export: { icon: 'download', desc: 'Save terminal output' },
  Paste: { icon: 'clipboard', desc: 'Paste from the clipboard' },
  Copy: { icon: 'copy', desc: 'Copy the selection' },
  'Select all': { icon: 'select', desc: 'Select the scrollback' },
  Snippets: { icon: 'snippets', desc: 'Insert a saved command' },
  Wake: { icon: 'wake', desc: 'Keep the screen awake' },
  Fullscreen: { icon: 'fullscreen', desc: 'Use the whole screen' },
  Lock: { icon: 'lock', desc: 'Lock this session' },
  Sync: { icon: 'sync', desc: 'Export settings with a sync token' },
  Split: { icon: 'split', desc: 'Split the terminal into panes' }
};
const ACTION_META = {
  settingsBtn: { icon: 'settings', desc: 'Terminal style, theme, and voice' },
  reconnectBtn: { icon: 'refresh', desc: 'Reconnect the shell' },
  closeBtn: { icon: 'close', desc: 'End this terminal session', danger: true }
};

export async function init(T1) {
  const body = document.body;
  const shell = document.querySelector('.app-shell');
  const header = document.querySelector('.terminal-header');
  body.classList.add('workspace');

  const sidebar = document.createElement('nav');
  sidebar.className = 'workspace-nav';
  sidebar.setAttribute('aria-label', 'Townmouse workspaces');
  sidebar.innerHTML =
    '<div class="workspace-brand"><div class="brand-art"><img class="brand-mascot" src="/brand/townmouse-monocled.webp" alt=""></div><span>Townmouse<small>Agent workspace</small></span></div>' +
    '<button id="workspace-terminal" type="button">' + icon('terminal') + '<span>Terminal</span></button>' +
    '<button id="workspace-browser" type="button">' + icon('browser') + '<span>Browser</span></button>' +
    '<div class="workspace-label">Tabs</div>' +
    '<div id="browser-tabs" role="tablist" aria-label="Browser tabs"></div>' +
    '<button id="new-browser" type="button">' + icon('plus') + '<span>New tab</span></button>' +
    '<div class="workspace-label">Agent</div>' +
    '<button id="agent-browser" type="button">' + icon('agent') + '<span>Agent</span></button>' +
    '<button id="workspace-panes" type="button">' + icon('split') + '<span>Panes</span></button>' +
    '<button id="workspace-attach" type="button">' + icon('plus') + '<span>Attach</span></button>' +
    '<div class="nav-bottom"><button id="workspace-tools" type="button">' + icon('tools') + '<span>Tools</span></button><a class="workspace-credit" href="https://floydslabs.com" target="_blank" rel="noreferrer"><img src="/brand/floydslabs-credit.webp" alt=""><span>Built at Floyd’s Labs</span></a><p class="nav-status" id="workspace-server">Local server</p></div>';
  body.append(sidebar);
  sidebar.querySelectorAll('button').forEach((button) => button.setAttribute('aria-label', button.textContent.trim()));
  sidebar.querySelector('#agent-browser')?.setAttribute('aria-label', 'Agent browser');
  sidebar.querySelector('#workspace-browser')?.setAttribute('aria-label', 'Browser workspace');
  sidebar.querySelector('#workspace-panes')?.setAttribute('aria-label', 'Pane workspace');
  sidebar.querySelector('#workspace-attach')?.setAttribute('aria-label', 'Attach a file to the terminal');
  sidebar.querySelector('#workspace-tools')?.setAttribute('aria-label', 'Tools and settings');

  // Desktop can trade the labeled menu for a 72px rail, giving the live
  // surfaces the reclaimed width. The choice survives reloads.
  const navToggle = document.createElement('button');
  navToggle.type = 'button';
  navToggle.id = 'workspace-nav-toggle';
  navToggle.className = 'workspace-nav-toggle';
  navToggle.innerHTML = icon('chevron') + '<span>Collapse</span>';
  sidebar.prepend(navToggle);
  const LS_NAV = 'townmouse.navCollapsed';
  const LS_BROWSER_CHROME = 'townmouse.browserChrome';
  const setNavCollapsed = (collapsed) => {
    body.classList.toggle('nav-collapsed', collapsed);
    navToggle.setAttribute('aria-expanded', String(!collapsed));
    navToggle.setAttribute('aria-label', collapsed ? 'Expand navigation' : 'Collapse navigation');
    navToggle.querySelector('span').textContent = collapsed ? 'Expand' : 'Collapse';
    try { localStorage.setItem(LS_NAV, collapsed ? '1' : '0'); } catch (_) { /* storage may be blocked */ }
  };
  let navCollapsed = false;
  try { navCollapsed = localStorage.getItem(LS_NAV) === '1'; } catch (_) { /* default expanded */ }
  setNavCollapsed(navCollapsed);
  navToggle.addEventListener('click', () => setNavCollapsed(!body.classList.contains('nav-collapsed')));

  const browser = document.createElement('section');
  browser.className = 'browser-surface';
  browser.hidden = true;
  browser.setAttribute('aria-label', 'Townmouse browser workspace');
  browser.innerHTML =
    '<div class="browser-tabstrip">' +
      '<div class="browser-tablist" id="browser-tablist" role="tablist" aria-label="Browser tabs"></div>' +
      '<button type="button" id="new-browser-inline" class="browser-icon-button" aria-label="New browser tab" title="New tab">' + icon('plus') + '</button>' +
      '<button type="button" id="browser-share-toggle" class="browser-strip-button" aria-label="Sharing and tab controls" aria-controls="browser-permissions" aria-expanded="false">' + icon('share') + '<span>Share</span></button>' +
      '<button type="button" id="browser-expand" class="browser-icon-button" aria-label="Expand browser view" aria-expanded="false" title="Expand browser view">' + icon('expand') + '</button>' +
      '<button type="button" id="hide-browser-compact" class="browser-strip-button" aria-label="Hide browser view" title="Hide view">' + icon('hide') + '<span>Hide</span></button>' +
    '</div>' +
    '<button type="button" id="browser-chrome-restore" class="browser-chrome-restore" hidden aria-label="Show browser controls">' +
      icon('chevron') + '<span class="browser-chrome-restore-title" id="browser-chrome-restore-title">New tab</span>' +
      '<span class="browser-chrome-restore-hint">Show controls</span>' +
    '</button>' +
    '<header class="browser-heading"><div><span class="browser-eyebrow">Browser workspace</span><h2 id="browser-title">New tab</h2></div><button type="button" id="hide-browser" aria-label="Hide browser view">Hide view</button></header>' +
    '<form id="browser-address">' +
      '<button type="button" id="browser-back" aria-label="Go back" title="Back">‹</button>' +
      '<button type="button" id="browser-forward" aria-label="Go forward" title="Forward">›</button>' +
      '<button type="button" id="browser-reload" aria-label="Reload page" title="Reload">↻</button>' +
      '<input id="browser-url" aria-label="Web or local address" placeholder="Search or enter address" autocomplete="off">' +
      '<button type="button" id="browser-share-bottom" class="browser-strip-button" aria-label="Sharing and tab controls" aria-controls="browser-permissions" aria-expanded="false">' + icon('share') + '<span>Share</span></button>' +
      '<button type="button" id="browser-chrome-toggle" class="browser-strip-button" aria-label="Collapse browser controls" aria-expanded="true" title="Collapse browser controls">' + icon('chevron') + '<span>Collapse</span></button>' +
      '<button type="submit">Go</button>' +
    '</form>' +
    '<div class="browser-permissions" id="browser-permissions">' +
      '<label for="browser-share">Agent access</label>' +
      '<select id="browser-share" aria-label="Agent access"><option value="private">Private</option><option value="view">View only</option><option value="control">Allow control</option></select>' +
      '<button type="button" id="copy-agent">Copy connection</button>' +
      '<button type="button" id="browser-read">Read page</button>' +
      '<button type="button" id="close-browser" aria-label="Close current browser tab">Close tab</button>' +
    '</div>' +
    '<div id="browser-message" role="status">' +
      '<span class="browser-badge" id="browser-kind">Human</span>' +
      '<span class="browser-badge" id="browser-permission">Private</span>' +
      '<strong id="browser-title-compact">New tab</strong>' +
      '<span id="browser-message-text"></span>' +
    '</div>' +
    '<div class="browser-canvas">' +
      '<img id="browser-frame" alt="Live browser page. Click to interact; use the text field below for typing." tabindex="0" hidden>' +
      '<div id="browser-empty"><h3>A place for the web</h3><p>Open documentation, preview a local app,<br>or work alongside your terminal agent.</p></div>' +
    '</div>' +
    '<form id="browser-type"><input aria-label="Text to send to browser" placeholder="Type into the focused page field"><button type="submit">Send</button><button type="button" id="browser-tab" aria-label="Send Tab key">Tab</button><button type="button" id="browser-enter" aria-label="Send Enter key">Enter</button></form>';
  const splitHandle = document.createElement('div');
  splitHandle.className = 'split-handle';
  splitHandle.id = 'split-handle';
  splitHandle.setAttribute('role', 'separator');
  splitHandle.setAttribute('aria-orientation', 'horizontal');
  splitHandle.setAttribute('aria-label', 'Resize terminal and browser');
  splitHandle.setAttribute('aria-valuemin', '30');
  splitHandle.setAttribute('aria-valuemax', '80');
  splitHandle.setAttribute('aria-valuenow', '60');
  splitHandle.tabIndex = 0;
  shell.append(splitHandle);
  shell.append(browser);

  const drawer = document.createElement('dialog');
  drawer.className = 'workspace-drawer';
  drawer.id = 'workspace-drawer';
  drawer.setAttribute('aria-label', 'Tools and settings');
  drawer.innerHTML =
    '<header><div><small>Townmouse controls</small><h2>Tools &amp; settings</h2></div><button id="drawer-close" type="button">Done</button></header>' +
    '<input id="tool-filter" placeholder="Find a tool" aria-label="Find a tool" autocomplete="off">' +
    '<div class="drawer-groups" id="drawer-groups">' +
      '<section class="drawer-group drawer-group-workspace" data-group="workspace"><h3>Workspace</h3><div class="drawer-list" id="drawer-workspace"></div></section>' +
      '<section class="drawer-group" data-group="session"><h3>Session</h3><div class="drawer-list" id="drawer-session"></div></section>' +
      '<section class="drawer-group" data-group="appearance"><h3>Appearance</h3><div class="drawer-list" id="drawer-appearance"></div></section>' +
      '<section class="drawer-group" data-group="tools"><h3>Terminal tools</h3><div class="drawer-list" id="drawer-tools"></div></section>' +
    '</div>' +
    '<p class="drawer-empty" id="tool-empty" hidden>No matching tools.</p>' +
    '<a class="drawer-credit" href="https://floydslabs.com" target="_blank" rel="noreferrer"><img src="/brand/floydslabs-credit.webp" alt=""><span><small>Built by</small>Floyd’s Labs</span></a>';
  body.append(drawer);

  const sessionMenu = document.createElement('dialog');
  sessionMenu.className = 'workspace-drawer session-menu';
  sessionMenu.id = 'session-menu';
  sessionMenu.setAttribute('aria-label', 'Terminal sessions');
  sessionMenu.innerHTML =
    '<header><div><small>Terminal sessions</small><h2>Sessions</h2></div><button id="session-menu-close" type="button">Done</button></header>' +
    '<p class="session-menu-count" id="session-menu-count" role="status"></p>' +
    '<div id="session-menu-list" class="drawer-list" role="list" aria-label="Shells"></div>' +
    '<button id="session-menu-new" type="button" class="drawer-row">' + icon('plus') + '<span class="drawer-row-copy" data-desc="Start another shell"><span class="drawer-row-name">New session</span></span></button>';
  body.append(sessionMenu);

  // One confirmation for every close, from a chip, from the Sessions list or
  // from Tools. It names the shell and says what happens next.
  const closeConfirm = document.createElement('dialog');
  closeConfirm.className = 'workspace-drawer workspace-confirm';
  closeConfirm.id = 'close-confirm';
  closeConfirm.setAttribute('aria-labelledby', 'close-confirm-title');
  closeConfirm.innerHTML =
    '<header><div><small>Session</small><h2 id="close-confirm-title">Close terminal?</h2></div></header>' +
    '<p id="close-confirm-text"></p>' +
    '<div class="confirm-actions"><button id="close-confirm-cancel" type="button">Cancel</button><button id="close-confirm-close" type="button" class="danger">Close terminal</button></div>';
  body.append(closeConfirm);

  const $ = (id) => document.getElementById(id);
  // One dock, one panel. Opening a panel closes the others so two surfaces
  // never stack in the same reserved strip.
  let dockTrigger = null;
  const closeOtherDocks = (keep) => {
    document.querySelectorAll('dialog.workspace-drawer[open]').forEach((dialog) => {
      if (dialog !== keep) dialog.close();
    });
    // Settings is a div, not a dialog, so the selector above cannot see it.
    // Close it here or Tools/Sessions can stack on top of it in the same dock.
    const settings = document.getElementById('settingsModal');
    if (settings && settings !== keep && settings.classList.contains('open')) {
      settings.classList.remove('open');
    }
  };
  const settingsModal = document.getElementById('settingsModal');
  const terminalActions = document.querySelector('.terminal-actions');
  const toolbar = $('t1toolbar');

  function makeRow(button, meta) {
    const label = button.textContent.trim();
    button.classList.add('drawer-row');
    if (meta.danger) button.classList.add('drawer-row-danger');
    button.dataset.search = (label + ' ' + (meta.desc || '')).toLowerCase();
    button.setAttribute('aria-label', label + (meta.desc ? '. ' + meta.desc : ''));
    button.innerHTML = icon(meta.icon || 'dot') +
      '<span class="drawer-row-copy" data-desc="' + escapeHtml(meta.desc || '') + '"><span class="drawer-row-name">' + escapeHtml(label) + '</span></span>';
  }

  if (terminalActions) {
    const settings = terminalActions.querySelector('#settingsBtn');
    const reconnectButton = terminalActions.querySelector('#reconnectBtn');
    const close = terminalActions.querySelector('#closeBtn');
    if (settings) { makeRow(settings, ACTION_META.settingsBtn); $('drawer-appearance').append(settings); }
    if (reconnectButton) { makeRow(reconnectButton, ACTION_META.reconnectBtn); $('drawer-session').append(reconnectButton); }
    if (close) {
      close.textContent = 'Close terminal';
      makeRow(close, ACTION_META.closeBtn);
      $('drawer-session').append(close);
    }
    terminalActions.remove();
  }

  const newSessionRow = document.createElement('button');
  newSessionRow.type = 'button';
  newSessionRow.id = 'drawer-new-session';
  newSessionRow.className = 'drawer-row';
  newSessionRow.dataset.search = 'new session start another shell';
  newSessionRow.setAttribute('aria-label', 'New session. Start another shell.');
  newSessionRow.innerHTML = icon('plus') + '<span class="drawer-row-copy"><span class="drawer-row-name">New session</span><span class="drawer-row-desc">Start another shell</span></span>';
  newSessionRow.addEventListener('click', () => {
    // The same guarded action the header's + uses: at the session limit it
    // opens the Sessions list instead of starting one.
    window.__terminalOne?.requestNewSession?.();
  });
  $('drawer-session').prepend(newSessionRow);

  if (toolbar) {
    const fontGroup = toolbar.querySelector('.t1font-group');
    if (fontGroup) {
      const fontRow = document.createElement('div');
      fontRow.className = 'drawer-row drawer-font-row';
      fontRow.dataset.search = 'text size terminal font size';
      fontRow.innerHTML = '<span class="drawer-row-copy"><span class="drawer-row-name">Text size</span><span class="drawer-row-desc">Terminal font size</span></span>';
      fontRow.append(fontGroup);
      $('drawer-appearance').append(fontRow);
    }
    $('drawer-tools').append(toolbar);
    for (const button of [...toolbar.querySelectorAll(':scope > button')]) {
      const label = button.textContent.trim();
      makeRow(button, TOOL_META[label] || { icon: 'dot' });
    }
    toolbar.classList.add('drawer-list');
    const syncPressed = () => {
      toolbar.querySelectorAll('.drawer-row').forEach((row) => {
        if (row.classList.contains('active')) row.setAttribute('aria-pressed', 'true');
        else row.removeAttribute('aria-pressed');
      });
    };
    syncPressed();
    new MutationObserver(syncPressed).observe(toolbar, { subtree: true, attributes: true, attributeFilter: ['class'] });
  }

  const readerRow = document.createElement('button');
  readerRow.type = 'button';
  readerRow.id = 'drawer-reader';
  readerRow.textContent = 'Reader view';
  makeRow(readerRow, { icon: 'dot', desc: 'Word-wrapped transcript for long agent output' });
  readerRow.addEventListener('click', () => {
    drawer.close();
    openReaderView();
  });
  $('drawer-tools').append(readerRow);

  // Phone navigation is four surfaces. Panes and Attach are actions, so they
  // live here as labeled rows instead of competing for a sixth bottom-nav slot.
  for (const [label, desc, iconName, target] of [
    ['Panes', 'Open the four-pane workspace', 'split', 'workspace-panes'],
    ['Attach a file', 'Upload into the terminal', 'plus', 'workspace-attach']
  ]) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'drawer-row drawer-phone-only';
    row.dataset.search = (label + ' ' + desc).toLowerCase();
    row.setAttribute('aria-label', label + '. ' + desc);
    row.innerHTML = icon(iconName) +
      '<span class="drawer-row-copy"><span class="drawer-row-name">' + label + '</span><span class="drawer-row-desc">' + desc + '</span></span>';
    row.addEventListener('click', () => {
      row.closest('dialog')?.close();
      $(target)?.click();
    });
    $('drawer-workspace').append(row);
  }

  const isNarrow = () => window.matchMedia('(max-width: 699px)').matches;
  const isTouch = () => window.matchMedia('(pointer: coarse)').matches;
  const setMessage = (message) => { const el = $('browser-message-text'); if (el) el.textContent = message; };
  const setAddressPlaceholder = () => {
    $('browser-url').placeholder = isNarrow()
      ? 'Search or address'
      : 'Search or enter address';
  };
  setAddressPlaceholder();
  window.addEventListener('resize', setAddressPlaceholder);

  function filterDrawer(query) {
    const value = query.trim().toLowerCase();
    let matches = 0;
    drawer.querySelectorAll('[data-search]').forEach((row) => {
      const show = !value || row.dataset.search.includes(value);
      row.hidden = !show;
      if (show) matches += 1;
    });
    drawer.querySelectorAll('.drawer-group').forEach((group) => {
      const rows = [...group.querySelectorAll('[data-search]')];
      group.hidden = rows.length > 0 && rows.every((row) => row.hidden);
    });
    $('tool-empty').hidden = matches > 0 || !value;
  }

  // ── Sessions: the pill, the list and the confirmation ─────────────────────
  // All three read one thing, the server's list, which the page script keeps
  // and announces as `t1:session-ready` and `t1:sessions-change`. None of them
  // keeps a list of its own. An earlier version did (session names in
  // localStorage), which is how chips for ended shells came to stay.
  const statusWrap = header.querySelector('.statuswrap');
  const sessionApi = () => window.__terminalOne || {};
  const sessionsNow = () => sessionApi().sessions?.() || [];
  const sessionViewNow = () => sessionApi().sessionView?.() || { state: 'connecting', current: null, max: 0, known: false };

  const sessionPill = document.createElement('button');
  sessionPill.type = 'button';
  sessionPill.className = 'workspace-session-pill';
  sessionPill.id = 'workspace-session-pill';
  sessionPill.setAttribute('aria-haspopup', 'dialog');
  sessionPill.setAttribute('aria-controls', 'session-menu');
  sessionPill.setAttribute('aria-expanded', 'false');
  sessionPill.setAttribute('aria-label', 'Sessions');
  // The label is its own element so a long one is cut with an ellipsis while
  // the chevron that says "this opens a list" stays in view. The folder is a
  // separate span: it is the first thing the header gives up.
  const sessionPillLabel = document.createElement('span');
  sessionPillLabel.className = 'workspace-session-pill-label';
  const sessionPillName = document.createElement('span');
  sessionPillName.className = 'workspace-session-pill-name';
  const sessionPillFolder = document.createElement('span');
  sessionPillFolder.className = 'workspace-session-pill-folder';
  sessionPillLabel.append(sessionPillName, sessionPillFolder);
  sessionPill.append(sessionPillLabel);
  header.insertBefore(sessionPill, statusWrap);

  const reconnect = document.createElement('button');
  reconnect.type = 'button';
  reconnect.id = 'workspace-reconnect';
  reconnect.className = 'workspace-reconnect';
  reconnect.textContent = 'Reconnect';
  reconnect.hidden = true;
  header.insertBefore(reconnect, statusWrap);

  const baseName = (value) => String(value || '').split('/').filter(Boolean).pop() || '';
  function ago(from) {
    const ms = from ? Date.now() - from : 0;
    if (!from || ms < 60_000) return 'just now';
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
    if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
    return `${Math.floor(ms / 86_400_000)}d ago`;
  }

  // The pill names the shell this window is in and opens the list.
  function renderSessionPill() {
    const view = sessionViewNow();
    const current = view.state === 'live' ? view.current : null;
    const name = current?.name || '';
    const folder = current?.cwd ? baseName(current.cwd) : '';
    sessionPillName.textContent = name || (view.state === 'ended' ? 'Sessions' : 'Shell');
    sessionPillFolder.textContent = name && folder ? ` · ${folder}` : '';
    sessionPill.title = name
      ? `Sessions. Current shell: ${name}${current?.cwd ? ` (${current.cwd})` : ''}`
      : 'Sessions';
    sessionPill.setAttribute('aria-label', name ? `Sessions. Current shell: ${name}` : 'Sessions');
  }

  function iconButton(name, label, part, run) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `session-row-action session-row-${part}`;
    button.dataset.part = part;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.innerHTML = icon(name);
    button.addEventListener('click', run);
    return button;
  }

  function renderSessionMenu() {
    const list = $('session-menu-list');
    const view = sessionViewNow();
    const sessions = sessionsNow();
    const currentId = view.current?.id || '';
    // A row being renamed keeps its input; its rename redraws the list.
    if (list.querySelector('.session-row.renaming')) return;
    const focusedRow = document.activeElement?.closest?.('.session-row');
    const focusKey = focusedRow
      ? { id: focusedRow.dataset.sessionId, part: document.activeElement.dataset.part || 'main' }
      : null;
    list.innerHTML = '';
    for (const session of sessions) {
      const current = session.id === currentId;
      // The folder by name; the whole path is in the tooltip. A row is narrow.
      const facts = [
        session.createdBy === 'agent' ? 'started by agent' : '',
        session.cwd ? baseName(session.cwd) : '',
        `started ${ago(session.createdAt)}`
      ].filter(Boolean).join(' · ');
      const row = document.createElement('div');
      row.className = 'session-row' + (current ? ' active' : '');
      row.dataset.sessionId = session.id;
      row.setAttribute('role', 'listitem');
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'drawer-row session-row-main' + (current ? ' active' : '');
      main.dataset.part = 'main';
      if (current) main.setAttribute('aria-current', 'true');
      main.setAttribute('aria-label', `${session.name}. ${current ? 'Current session' : 'Switch to this session'}`);
      if (session.cwd) main.title = session.cwd;
      main.innerHTML = icon('session') + '<span class="drawer-row-copy"><span class="drawer-row-name session-row-name"></span></span>';
      main.querySelector('.session-row-name').textContent = session.name;
      main.querySelector('.drawer-row-copy').dataset.desc = current
        ? (facts ? `Current session · ${facts}` : 'Current session')
        : facts || 'Switch to this session';
      main.addEventListener('click', () => {
        sessionMenu.close();
        sessionApi().switchSession?.(session.id);
      });
      row.append(
        main,
        iconButton('edit', `Rename ${session.name}`, 'rename', () => startRename(row, session)),
        // The list is left open here so the confirmation knows to come back
        // to it afterwards.
        iconButton('close', `Close ${session.name}`, 'close', () => requestClose(session.id))
      );
      list.append(row);
    }
    if (!sessions.length) {
      const empty = document.createElement('p');
      empty.className = 'session-menu-empty';
      empty.textContent = view.state === 'ended'
        ? 'No shell is open. Start one below.'
        : 'No shell is open besides this one.';
      list.append(empty);
    }
    // The limit is stated where the person would hit it.
    const max = view.max || 0;
    const atLimit = Boolean(max && sessions.length >= max);
    $('session-menu-count').textContent = max
      ? (atLimit ? `All ${max} sessions are in use` : `${sessions.length} of ${max} sessions in use`)
      : '';
    $('session-menu-new').disabled = atLimit;
    $('session-menu-new').querySelector('.drawer-row-copy').dataset.desc = atLimit
      ? 'Close a session above to start another'
      : 'Start another shell';
    if (focusKey) {
      const row = list.querySelector(`.session-row[data-session-id="${focusKey.id}"]`);
      const target = row?.querySelector(`[data-part="${focusKey.part}"]`) || list.querySelector('.session-row [data-part="main"]');
      target?.focus({ preventScroll: true });
    }
  }

  // A name is edited in the row itself: Enter saves, Escape or leaving keeps
  // the old one. The name is kept by the server, so every window sees it.
  function startRename(row, session) {
    if (row.classList.contains('renaming')) return;
    const main = row.querySelector('.session-row-main');
    const name = main.querySelector('.drawer-row-name');
    const copy = main.querySelector('.drawer-row-copy');
    const before = name.textContent;
    const described = copy.dataset.desc;
    const restore = (refocus = false) => {
      row.classList.remove('renaming');
      name.textContent = before;
      copy.dataset.desc = described;
      // After Escape the keyboard goes back to the row's control. After a
      // click elsewhere it stays where the person put it.
      if (refocus && row.isConnected) row.querySelector('.session-row-rename')?.focus({ preventScroll: true });
    };
    row.classList.add('renaming');
    copy.dataset.desc = 'Enter saves · Escape keeps the old name';
    name.textContent = '';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'session-row-input';
    input.value = before;
    input.maxLength = 40;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', `New name for ${before}`);
    name.append(input);
    input.focus();
    input.select();
    let settled = false;
    const finish = async (save, refocus = false) => {
      if (settled) return;
      settled = true;
      const wanted = input.value;
      if (!save || wanted.trim() === before) {
        restore(refocus);
        return;
      }
      // The row is let go before the answer so the list the server then
      // broadcasts can redraw it with the new name.
      row.classList.remove('renaming');
      const result = await sessionApi().renameSession?.(session.id, wanted);
      if (!result || !result.ok) {
        T1.toast((result && result.error) || 'That name was not saved.', 'warn');
        restore(true);
      }
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); void finish(false, true); }
    });
    input.addEventListener('blur', () => { void finish(false); });
  }

  function openSessionMenu() {
    dockTrigger = sessionPill;
    renderSessionMenu();
    // Shown before any other dock is closed. Closing first leaves one layout
    // with no dock, the header widens for it, and the row of chips loses its
    // scroll place (the current chip scrolls out of view) with no resize left
    // for an observer to see.
    if (!sessionMenu.open) sessionMenu.show();
    closeOtherDocks(sessionMenu);
    sessionPill.setAttribute('aria-expanded', 'true');
    const list = $('session-menu-list');
    const start = list.querySelector('.session-row.active [data-part="main"]') ||
      list.querySelector('.session-row [data-part="main"]') ||
      (!$('session-menu-new').disabled ? $('session-menu-new') : $('session-menu-close'));
    start?.focus({ preventScroll: true });
  }

  // Every close asks first, in the app's own confirmation: it is the one
  // action here that cannot be taken back. It names the shell and says what
  // happens to this window afterwards.
  let closeTarget = null;
  let backToSessions = false;
  function requestClose(id) {
    const target = id || sessionViewNow().current?.id;
    const session = sessionsNow().find((candidate) => candidate.id === target);
    if (!session) return;
    const view = sessionViewNow();
    const current = view.state === 'live' && view.current?.id === session.id;
    const others = sessionsNow().filter((candidate) => candidate.id !== session.id);
    closeTarget = session.id;
    $('close-confirm-title').textContent = `Close “${session.name}”?`;
    $('close-confirm-text').textContent = 'This ends its shell. Anything still running in it stops. ' +
      (!current ? 'You stay in the shell you are viewing.'
        : others.length ? 'This window then moves to another shell.'
          : 'It is the only session, so no shell will be open afterwards.');
    backToSessions = sessionMenu.open;
    dockTrigger = document.activeElement;
    // Shown before the Sessions list is closed, so the dock's space never
    // lapses in between (see openSessionMenu).
    if (!closeConfirm.open) closeConfirm.show();
    closeOtherDocks(closeConfirm);
    $('close-confirm-cancel').focus();
  }

  function requestNewSession() {
    const view = sessionViewNow();
    const count = sessionsNow().length;
    if (view.known && view.max && count >= view.max) {
      // At the limit, plainly: say so, and open the list where every shell
      // can be closed.
      T1.toast(`All ${view.max} sessions are in use. Close one to start another.`, 'warn');
      openSessionMenu();
      return;
    }
    sessionApi().newSession?.();
  }

  sessionPill.addEventListener('click', openSessionMenu);
  sessionMenu.addEventListener('close', () => sessionPill.setAttribute('aria-expanded', 'false'));
  $('session-menu-close').onclick = () => sessionMenu.close();
  $('session-menu-new').onclick = () => {
    sessionMenu.close();
    requestNewSession();
  };
  sessionMenu.addEventListener('click', (event) => { if (event.target === sessionMenu) sessionMenu.close(); });

  $('close-confirm-cancel').onclick = () => closeConfirm.close();
  $('close-confirm-close').onclick = () => {
    const id = closeTarget;
    closeConfirm.close();
    if (id) void sessionApi().closeSession?.(id);
  };
  closeConfirm.addEventListener('click', (event) => { if (event.target === closeConfirm) closeConfirm.close(); });
  closeConfirm.addEventListener('close', () => {
    // Back to the list whether the shell was closed or kept: closing several
    // should not mean reopening the list for each.
    if (!backToSessions) return;
    backToSessions = false;
    openSessionMenu();
  });

  // The row (features/session-manager.mjs) asks for these two by name.
  Object.assign(window.__terminalOne, { requestNewSession, requestClose });

  // The title gives way last. When it is short by less than a couple of pixels
  // (the rounding of flex layout) its text is clipped rather than given an
  // ellipsis; an ellipsis means the title really had to shrink.
  const titleText = header.querySelector('.terminal-title > span');
  const settleTitle = () => {
    if (!titleText) return;
    titleText.classList.toggle('title-clip', titleText.scrollWidth - titleText.clientWidth < 2);
  };
  const settleTitleSoon = () => requestAnimationFrame(settleTitle);

  const renderSessions = () => {
    renderSessionPill();
    if (sessionMenu.open) renderSessionMenu();
    settleTitleSoon();
  };
  for (const name of ['t1:session-ready', 't1:sessions-change']) window.addEventListener(name, renderSessions);
  window.addEventListener('resize', settleTitleSoon);
  // A dock opening or closing changes the header's width without a resize event.
  if (typeof ResizeObserver === 'function') new ResizeObserver(settleTitleSoon).observe(header);
  renderSessions();

  const statusEl = $('status');
  if (statusEl) {
    // With no shell on purpose the connection itself is fine; there is
    // nothing to reconnect.
    const updateReconnect = () => {
      reconnect.hidden = statusEl.classList.contains('connected') || statusEl.textContent.includes('No shell');
    };
    new MutationObserver(updateReconnect).observe(statusEl, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
    updateReconnect();
  }
  reconnect.addEventListener('click', () => $('reconnectBtn')?.click());

  // Settings focus restoration after the inherited close handler runs.
  if (settingsModal) {
    new MutationObserver(() => {
      if (settingsModal.classList.contains('open')) return;
      setTimeout(() => {
        // Closing Settings to open another dock must not steal that dock's focus.
        if (document.querySelector('dialog.workspace-drawer[open]')) return;
        $('workspace-tools')?.focus();
      }, 0);
    }).observe(settingsModal, { attributes: true, attributeFilter: ['class'] });
  }

  // ── Split handle and browser expand ────────────────────────────────────────
  const desktopSplitQuery = window.matchMedia('(min-width: 1100px)');
  function splitOrientation() {
    return desktopSplitQuery.matches ? 'vertical' : 'horizontal';
  }
  function splitVariable() {
    return splitOrientation() === 'vertical' ? '--terminal-split' : '--browser-split';
  }
  function currentSplit() {
    const fallback = splitOrientation() === 'vertical' ? 47 : 60;
    const value = parseFloat(getComputedStyle(shell).getPropertyValue(splitVariable()));
    return Number.isFinite(value) ? value : fallback;
  }
  function splitBounds() {
    if (splitOrientation() === 'vertical') {
      const width = shell.getBoundingClientRect().width || 0;
      if (width > 0) {
        const min = Math.max(25, (320 / width) * 100);
        const max = Math.min(75, ((width - 12 - 420) / width) * 100);
        if (max > min) return { min, max };
      }
    }
    return { min: 25, max: 75 };
  }
  function setSplit(value) {
    const bounds = splitBounds();
    const next = Math.max(bounds.min, Math.min(bounds.max, value));
    shell.style.setProperty(splitVariable(), next + '%');
    splitHandle.setAttribute('aria-valuemin', String(Math.round(bounds.min)));
    splitHandle.setAttribute('aria-valuemax', String(Math.round(bounds.max)));
    splitHandle.setAttribute('aria-valuenow', String(Math.round(next)));
    splitHandle.setAttribute('aria-valuetext',
      (splitOrientation() === 'vertical' ? 'Terminal ' : 'Browser ') + Math.round(next) + ' percent');
  }
  function syncSplitOrientation() {
    const orientation = splitOrientation();
    splitHandle.dataset.orientation = orientation;
    splitHandle.setAttribute('aria-orientation', orientation);
    setSplit(currentSplit());
  }
  window.addEventListener('resize', () => {
    if (!browser.hidden) setSplit(currentSplit());
  });
  shell.style.setProperty('--terminal-split', '47%');
  shell.style.setProperty('--browser-split', '60%');
  syncSplitOrientation();
  desktopSplitQuery.addEventListener?.('change', syncSplitOrientation);
  let splitDrag = null;
  splitHandle.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const rect = shell.getBoundingClientRect();
    splitDrag = {
      x: event.clientX,
      y: event.clientY,
      split: currentSplit(),
      orientation: splitOrientation(),
      width: rect.width || 1,
      height: rect.height || 1
    };
    splitHandle.setPointerCapture?.(event.pointerId);
    splitHandle.classList.add('split-drag');
    document.body.classList.add('split-dragging');
    event.preventDefault();
  });
  splitHandle.addEventListener('pointermove', (event) => {
    if (!splitDrag) return;
    if (splitDrag.orientation === 'vertical') {
      setSplit(splitDrag.split + ((event.clientX - splitDrag.x) / splitDrag.width) * 100);
    } else {
      setSplit(splitDrag.split - ((event.clientY - splitDrag.y) / splitDrag.height) * 100);
    }
  });
  const endSplit = () => {
    splitDrag = null;
    splitHandle.classList.remove('split-drag');
    document.body.classList.remove('split-dragging');
  };
  splitHandle.addEventListener('pointerup', endSplit);
  splitHandle.addEventListener('pointercancel', endSplit);
  splitHandle.addEventListener('lostpointercapture', endSplit);
  splitHandle.addEventListener('keydown', (event) => {
    const orientation = splitOrientation();
    let delta = 0;
    if (orientation === 'vertical') {
      if (event.key === 'ArrowLeft') delta = -3;
      if (event.key === 'ArrowRight') delta = 3;
    } else {
      if (event.key === 'ArrowUp') delta = -3;
      if (event.key === 'ArrowDown') delta = 3;
    }
    if (event.key === 'Home') delta = 25 - currentSplit();
    if (event.key === 'End') delta = 75 - currentSplit();
    if (!delta) return;
    event.preventDefault();
    setSplit(currentSplit() + delta);
  });

  $('browser-expand').addEventListener('click', () => {
    const open = body.classList.toggle('browser-max');
    const button = $('browser-expand');
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', open ? 'Collapse browser view' : 'Expand browser view');
    button.title = open ? 'Collapse browser view' : 'Expand browser view';
    button.innerHTML = icon(open ? 'collapse' : 'expand');
  });

  // ── Browser state and tabs ─────────────────────────────────────────────────
  let key;
  let tabs = [];
  let current = null;
  const permissionLabel = (permission) => permission === 'view' ? 'View only' : permission === 'control' ? 'Control' : 'Private';

  // The workspace key and the owner capability are minted per server process.
  // A server restart (or a long-lived tab) leaves the page holding a stale key;
  // recover the key from the owner cookie, and reload once if the cookie itself
  // was rotated. Without this, every browser action repeats "Only the owner…".
  let authRecovering = false;
  let authBlocked = false;
  async function fetchWorkspaceKey() {
    try {
      const res = await fetch('/api/browser/bootstrap', {
        headers: { 'Content-Type': 'application/json' }
      });
      if (!res.ok) return null;
      const value = await res.json();
      return value && typeof value.key === 'string' ? value.key : null;
    } catch (_) { return null; }
  }
  const RELOAD_GUARD_KEY = 'townmouse.ownerReloadAt';
  function readReloadGuard() {
    const now = Date.now();
    const valid = (value) => Number.isFinite(value) && value > 0 && value <= now;
    try {
      const stored = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
      if (valid(stored)) return stored;
    } catch (_) { /* storage blocked */ }
    // window.name survives a reload when Safari blocks cookies and storage.
    // Reject foreign/future values (a future timestamp would make the guard
    // arithmetic think a reload just happened forever).
    const match = /(?:^|;)townmouseReloadAt=(\d+)(?:;|$)/.exec(window.name || '');
    const fallback = match ? Number(match[1]) : 0;
    return valid(fallback) ? fallback : 0;
  }
  function writeReloadGuard(at) {
    try { sessionStorage.setItem(RELOAD_GUARD_KEY, String(at)); return; } catch (_) { /* storage blocked */ }
    window.name = `townmouseReloadAt=${at}`;
  }
  function queueResumeRequest(request) {
    if (!request || request.method === 'GET' || typeof request.path !== 'string') return;
    try {
      const raw = sessionStorage.getItem('townmouse.resume');
      const prior = raw ? JSON.parse(raw) : null;
      const queue = Array.isArray(prior) ? prior : prior ? [prior] : [];
      queue.push(request);
      sessionStorage.setItem('townmouse.resume', JSON.stringify(queue));
    } catch (_) { /* storage blocked; the reload still recovers the session */ }
  }
  function recoverOwnerSession(request) {
    if (authRecovering) {
      // A GET poll may already own the recovery/reload slot; do not drop a
      // user mutation that failed at the same moment.
      queueResumeRequest(request);
      return;
    }
    authRecovering = true;
    setMessage('Refreshing the owner session…');
    const last = readReloadGuard();
    if (Date.now() - last < 15000) {
      // A reload this soon after the last one did not fix the session. Stop
      // retrying (and stop polling) until the user reloads manually.
      authRecovering = false;
      authBlocked = true;
      setMessage('Owner session expired. Reload the page to reconnect.');
      return;
    }
    // Replay user actions that the stale key refused, so a click is not
    // silently lost. Background polls are not worth replaying; a fresh load
    // fetches state anyway.
    queueResumeRequest(request);
    writeReloadGuard(Date.now());
    location.reload();
    // If a beforeunload handler or a slow navigation keeps this document
    // alive, do not leave recovery latched forever.
    setTimeout(() => { authRecovering = false; }, 5000);
  }
  async function api(path = '', method = 'GET', data, retry = true, signal) {
    // Once the guarded recovery has given up, every poll would otherwise repeat
    // the rejected request (plus a bootstrap fetch) until a manual reload.
    if (authBlocked) throw new Error('Owner session expired. Reload the page to reconnect.');
    const res = await fetch('/api/browser' + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Workspace-Key': key || '' },
      ...(data ? { body: JSON.stringify(data) } : {}),
      ...(signal ? { signal } : {})
    });
    const value = await res.json().catch(() => ({}));
    if (res.ok) return value;
    const message = value.error || `Request failed (${res.status}).`;
    const ownerAuthFailure = res.status === 403 &&
      /^(Workspace access required|Only the owner can|Owner page required|Browser access token required)/.test(message);
    if (ownerAuthFailure && retry) {
      if (path === '/bootstrap') {
        // The page navigation already had its one chance to mint the owner
        // cookie. If bootstrap still denies, a reload cannot fix it (blocked
        // cookies or an offline/service-worker shell) and would loop forever.
        authBlocked = true;
        setMessage('Owner session unavailable. Reload with cookies enabled for this site.');
        throw new Error(message);
      }
      const fresh = await fetchWorkspaceKey();
      if (fresh) {
        key = fresh;
        return api(path, method, data, false);
      }
      recoverOwnerSession({ path, method, data });
    }
    throw new Error(message);
  }
  function safe(fn) {
    return async (event) => {
      try { await fn(event); }
      catch (error) {
        // The 403 that triggered recovery must not overwrite the "refreshing"
        // message with the owner restriction recovery exists to hide.
        if (authBlocked || authRecovering) return;
        setMessage(error.message);
        T1.toast?.(error.message);
      }
    };
  }

  function updateBrowserState() {
    if (!current) return;
    $('browser-kind').textContent = current.kind === 'agent' ? 'Agent' : 'Human';
    $('browser-permission').textContent = current.kind === 'agent' ? 'Control' : permissionLabel(current.permission);
    $('browser-kind').classList.toggle('agent', current.kind === 'agent');
  }

  function closeTab(tab) {
    return safe(async () => {
      if (!tab) return;
      const id = tab.id;
      const wasCurrent = current?.id === id;
      await api('/' + id, 'DELETE');
      tabs = tabs.filter((candidate) => candidate.id !== id);
      if (!wasCurrent) { renderTabs(); return; }
      current = null;
      const next = tabs.filter((candidate) => candidate.kind === 'human').at(-1) || tabs.find((candidate) => candidate.kind === 'agent');
      if (next) await show(next); else hide();
    })();
  }

  function renderTabContainer(container, list) {
    if (!container) return;
    for (const old of container.querySelectorAll('.browser-tab')) {
      if (!list.some((tab) => tab.id === old.dataset.id)) old.remove();
    }
    const blankCount = list.filter((tab) => tab.kind === 'human' && tab.title === 'about:blank').length;
    for (const [index, tab] of list.entries()) {
      let row = [...container.querySelectorAll('.browser-tab')].find((button) => button.dataset.id === tab.id);
      if (!row) {
        row = document.createElement('div');
        row.dataset.id = tab.id;
        row.className = 'browser-tab';
        row.setAttribute('role', 'tab');
        row.innerHTML = icon(tab.kind === 'agent' ? 'agent' : 'browser') +
          '<span class="browser-tab-label"></span>' +
          '<span class="browser-tab-badge"></span>' +
          '<button type="button" class="browser-tab-close" aria-label="Close tab">×</button>';
        row.addEventListener('click', safe(() => show(tab)));
        row.addEventListener('keydown', (event) => {
          if (event.target !== row) return;
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); safe(() => show(tab))(event); }
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            const buttons = [...container.querySelectorAll('.browser-tab')];
            const at = buttons.indexOf(row);
            const next = buttons[(at + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length];
            next?.focus();
          }
        });
        const close = row.querySelector('.browser-tab-close');
        close.addEventListener('click', (event) => { event.stopPropagation(); closeTab(tab); });
        close.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); closeTab(tab); }
        });
        container.append(row);
      }
      const blankIndex = list.slice(0, index + 1).filter((candidate) => candidate.kind === 'human' && candidate.title === 'about:blank').length;
      const label = tab.kind === 'agent'
        ? 'Agent browser'
        : (tab.title === 'about:blank'
          ? (blankCount > 1 ? 'New tab ' + blankIndex : 'New tab')
          : tab.title);
      row.querySelector('.browser-tab-label').textContent = label;
      const badge = row.querySelector('.browser-tab-badge');
      badge.textContent = tab.kind === 'agent' ? 'Agent' : 'Human';
      badge.classList.toggle('agent', tab.kind === 'agent');
      row.title = label + (tab.kind === 'agent' ? ', agent browser' : ', human browser tab');
      row.setAttribute('aria-label', label + (tab.kind === 'agent' ? ', agent browser' : ', human browser tab'));
      const selected = tab.id === current?.id;
      row.classList.toggle('selected', selected);
      row.setAttribute('aria-selected', String(selected));
      row.tabIndex = selected ? 0 : -1;
      if (selected) {
        requestAnimationFrame(() => {
          if (container.scrollWidth > container.clientWidth) {
            row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
        });
      }
    }
  }

  function selectNav(element, selected) {
    element.classList.toggle('selected', selected);
    if (selected) element.setAttribute('aria-current', 'page');
    else element.removeAttribute('aria-current');
  }

  function renderTabs() {
    renderTabContainer($('browser-tabs'), tabs);
    renderTabContainer($('browser-tablist'), tabs);
    // A collapsed desktop rail hides the sidebar tab list. Only then does the
    // browser strip earn its vertical height; one tab needs no switcher.
    body.classList.toggle('multi-tab', tabs.length > 1);
    selectNav($('workspace-terminal'), browser.hidden);
    selectNav($('workspace-browser'), !browser.hidden && current?.kind === 'human');
    selectNav($('agent-browser'), !browser.hidden && current?.kind === 'agent');
    updateBrowserState();
  }

  function hide() {
    browser.hidden = true;
    pictures.unseen();
    body.classList.remove('browser-open', 'browser-max');
    $('browser-expand').setAttribute('aria-expanded', 'false');
    $('browser-expand').innerHTML = icon('expand');
    browser.classList.remove('share-open');
    setShareExpanded(false);
    renderTabs();
    wakeChrome();
    window.dispatchEvent(new Event('resize'));
  }

  async function show(tab) {
    if (document.activeElement && document.activeElement.closest('.terminal-container')) document.activeElement.blur();
    current = tab;
    browser.hidden = false;
    body.classList.add('browser-open');
    setSplit(currentSplit());
    browser.classList.remove('share-open');
    setShareExpanded(false);
    $('browser-share').value = tab.permission || 'private';
    $('browser-url').value = tab.url === 'about:blank' ? '' : tab.url;
    updateBrowserState();
    renderTabs();
    wakeChrome();
    await resizeViewer();
    await refresh();
    window.dispatchEvent(new Event('resize'));
  }

  function setShareExpanded(open) {
    browser.classList.toggle('share-open', open);
    for (const id of ['browser-share-toggle', 'browser-share-bottom']) {
      const button = $(id);
      if (button) button.setAttribute('aria-expanded', String(open));
    }
  }
  function toggleShare() { setShareExpanded(!browser.classList.contains('share-open')); }

  // Browser chrome is collapsible so the page can use the whole surface. The
  // collapsed state is remembered; the restore strip names the current page so
  // a collapsed surface never becomes a mystery.
  let chromeCollapsed = false;
  try { chromeCollapsed = localStorage.getItem(LS_BROWSER_CHROME) === 'collapsed'; } catch (_) { /* storage may be blocked */ }
  function setChromeCollapsed(collapsed, persist = true) {
    chromeCollapsed = collapsed;
    browser.classList.toggle('chrome-collapsed', collapsed);
    const toggle = $('browser-chrome-toggle');
    const restore = $('browser-chrome-restore');
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-label', collapsed ? 'Show browser controls' : 'Collapse browser controls');
      toggle.title = collapsed ? 'Show browser controls' : 'Collapse browser controls';
    }
    if (restore) restore.hidden = !collapsed;
    if (collapsed) { browser.classList.remove('share-open'); setShareExpanded(false); }
    if (persist) {
      try { localStorage.setItem(LS_BROWSER_CHROME, collapsed ? 'collapsed' : 'expanded'); } catch (_) { /* storage may be blocked */ }
    }
    // The canvas changes size without a window resize, so tell the server.
    window.setTimeout(() => { resizeViewer().catch(() => {}); }, 0);
  }
  function updateChromeRestoreTitle(title) {
    const label = $('browser-chrome-restore-title');
    if (label) label.textContent = title || 'New tab';
  }

  async function resizeViewer() {
    if (!current || browser.hidden) return;
    const box = browser.querySelector('.browser-canvas');
    const width = box.clientWidth;
    const height = box.clientHeight;
    if (current.viewWidth === width && current.viewHeight === height) return;
    current.viewWidth = width;
    current.viewHeight = height;
    await api('/' + current.id + '/viewport', 'POST', { width, height });
  }
  // A docked panel changes the browser column without firing window.resize;
  // observe the canvas so the server viewport (and screenshot) follows the
  // visible surface instead of staying at its pre-dock size.
  const viewerResizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        clearTimeout(window.__browserResize);
        window.__browserResize = setTimeout(() => resizeViewer().catch(() => {}), 250);
      })
    : null;
  if (viewerResizeObserver) {
    const viewerBox = browser.querySelector('.browser-canvas');
    if (viewerBox) viewerResizeObserver.observe(viewerBox);
  }
  window.addEventListener('resize', () => {
    clearTimeout(window.__browserResize);
    window.__browserResize = setTimeout(() => resizeViewer().catch(() => {}), 250);
  });

  // ── The picture of the page ────────────────────────────────────────────────
  // One request at a time. While the Browser view can be seen, the request
  // waits on the server for the next picture (up to SNAPSHOT_WAIT_MS): a change
  // shows as it happens, and a still page costs one small request per wait and
  // sends no picture. While the view cannot be seen (the view hidden, another
  // tab in front, the window minimized, scrolled out of the window), nothing is
  // asked for until it can be seen again.
  const SNAPSHOT_WAIT_MS = 500;
  const SNAPSHOT_RETRY_MS = 60;
  // After something was done to the page, how long to wait for its picture
  // before answering; the stream keeps watching after that.
  const SNAPSHOT_ACTION_WAIT_MS = 150;
  let pictureOf = null;
  const pictures = createPictureLoop({
    waitMs: SNAPSHOT_WAIT_MS,
    retryMs: SNAPSHOT_RETRY_MS,
    viewed: () => Boolean(current) && !browser.hidden && viewWatch.viewed(),
    ready: () => Boolean(current),
    request: ({ watching, since, waitMs, signal }) => {
      pictureOf = current.id;
      return api('/' + current.id + '/snapshot' + (watching ? `?watch=1&since=${since}&wait=${waitMs}` : '?watch=0'), 'GET', undefined, true, signal);
    },
    apply: (snapshot, fresh) => {
      const id = pictureOf;
      if (current?.id !== id) return;
      Object.assign(current, snapshot);
      delete current.image;
      // Only a new picture is put on screen. While a page prompt is waiting the
      // last picture stays, instead of a broken one.
      if (fresh && snapshot.image) $('browser-frame').src = 'data:image/jpeg;base64,' + snapshot.image;
      const blank = snapshot.url === 'about:blank';
      $('browser-frame').hidden = blank;
      $('browser-empty').hidden = !blank;
      const title = current.kind === 'agent' ? 'Agent browser' : (snapshot.title || 'New tab');
      $('browser-title').textContent = title;
      $('browser-title-compact').textContent = title;
      updateChromeRestoreTitle(title);
      if (document.activeElement !== $('browser-url')) $('browser-url').value = blank ? '' : snapshot.url;
      updateBrowserState();
      renderTabs();
    },
    failure: (error) => {
      const id = pictureOf;
      if (/no longer exists|404/i.test(error.message || '')) {
        tabs = tabs.filter((candidate) => candidate.id !== id);
        if (current && current.id === id) {
          current = null;
          hide();
        } else {
          renderTabs();
        }
        setMessage('Browser tab closed; it was removed from the sidebar.');
      } else {
        setMessage(error.message || 'Browser snapshot failed.');
      }
    }
  });
  const viewWatch = createViewedWatch(browser.querySelector('.browser-canvas'), (viewed) => {
    if (viewed) pictures.ask(0);
    else pictures.unseen();
  });

  // One request now, for a picture of what was just done or just shown.
  async function refresh() {
    if (!current || browser.hidden || authBlocked || authRecovering) return;
    await pictures.refresh(SNAPSHOT_ACTION_WAIT_MS);
  }

  async function action(name, data = {}) {
    if (!current) return;
    await api('/' + current.id + '/action', 'POST', { action: name, ...data });
    await refresh();
  }

  const createBrowser = async () => {
    setMessage('Starting a private browser…');
    const tab = await api('', 'POST', { kind: 'human' });
    tabs.push(tab);
    await show(tab);
    setMessage('');
  };
  const openBrowser = async () => {
    const human = tabs.filter((tab) => tab.kind === 'human');
    if (current?.kind === 'human') { await show(current); return; }
    if (human.length) { await show(human[human.length - 1]); return; }
    await createBrowser();
  };
  const openAgent = async () => {
    let tab = tabs.find((candidate) => candidate.kind === 'agent');
    if (!tab) {
      tab = await api('', 'POST', { kind: 'agent' });
      tabs.push(tab);
    }
    await show(tab);
    setMessage(isNarrow()
      ? 'Agent browser keeps running when hidden. Copy its connection to your agent.'
      : 'The agent browser keeps running when this view is hidden. Copy its connection to your terminal agent.');
  };

  $('new-browser').onclick = safe(createBrowser);
  $('new-browser-inline').onclick = safe(createBrowser);
  $('workspace-browser').onclick = safe(openBrowser);
  $('agent-browser').onclick = safe(openAgent);
  $('workspace-panes').onclick = () => {
    // Keep the main terminal's WebSocket alive; navigating this window away
    // would leave its shell in the five-minute resume grace and then kill it.
    const opened = window.open('/panes.html', 'townmouse-panes');
    if (opened) opened.opener = null;
    else location.assign('/panes.html');
  };

  let readerView = null;
  let readerText = null;

  function refreshReaderView() {
    if (!readerText) return;
    const raw = window.__terminalOne?.text?.() || '';
    const lines = String(raw).replace(/\s+$/, '').split('\n');
    while (lines.length && !lines[0].trim()) lines.shift();
    readerText.textContent = lines.join('\n') || 'No terminal text yet.';
    readerText.scrollTop = 0;
  }

  function closeReaderView() {
    if (!readerView) return;
    readerView.hidden = true;
    try { document.querySelector('.xterm-helper-textarea')?.focus(); } catch (_) { /* no terminal */ }
  }

  function openReaderView() {
    if (!readerView) {
      readerView = document.createElement('section');
      readerView.id = 'reader-view';
      readerView.className = 'reader-view';
      readerView.hidden = true;
      readerView.setAttribute('role', 'dialog');
      readerView.setAttribute('aria-modal', 'true');
      readerView.setAttribute('aria-labelledby', 'reader-title');
      readerView.innerHTML =
        '<header class="reader-header">' +
          '<div><small>Word-wrapped transcript</small><h2 id="reader-title">Reader</h2></div>' +
          '<div class="reader-actions">' +
            '<button type="button" id="reader-refresh">Refresh</button>' +
            '<button type="button" id="reader-close" aria-label="Close reader">Close</button>' +
          '</div>' +
        '</header>' +
        '<pre class="reader-text" id="reader-text" tabindex="0"></pre>';
      readerView.querySelector('#reader-refresh').addEventListener('click', refreshReaderView);
      readerView.querySelector('#reader-close').addEventListener('click', closeReaderView);
      readerView.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { event.preventDefault(); closeReaderView(); }
      });
      body.append(readerView);
      readerText = readerView.querySelector('#reader-text');
    }
    readerView.hidden = false;
    refreshReaderView();
    readerView.querySelector('#reader-close').focus();
  }

  let attachmentCardTimer = 0;
  function copyAttachmentText(value, success) {
    const fallback = () => {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      body.append(area);
      area.select();
      try { document.execCommand('copy'); } catch (_) { /* nothing else to try */ }
      area.remove();
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(value).then(() => T1.toast?.(success), () => { fallback(); T1.toast?.(success); });
    } else {
      fallback();
      T1.toast?.(success);
    }
  }

  function showAttachmentCard(attachment, file) {
    let card = document.getElementById('attachment-card');
    if (!card) {
      card = document.createElement('aside');
      card.id = 'attachment-card';
      card.className = 'attachment-card';
      card.setAttribute('role', 'status');
      card.setAttribute('aria-live', 'polite');
      card.hidden = true;
      card.innerHTML =
        '<div class="attachment-card-head">' +
          '<span class="attachment-card-name"></span>' +
          '<button type="button" class="attachment-card-close" aria-label="Dismiss attachment">×</button>' +
        '</div>' +
        '<div class="attachment-card-row"><span>Path</span><code data-field="path"></code></div>' +
        '<div class="attachment-card-row"><span>URL</span><code data-field="url"></code></div>' +
        '<div class="attachment-card-actions">' +
          '<button type="button" data-attachment-action="copy-path">Copy path</button>' +
          '<button type="button" data-attachment-action="copy-url">Copy URL</button>' +
          '<button type="button" data-attachment-action="open-url">Open URL</button>' +
        '</div>';
      card.addEventListener('click', (event) => {
        const action = event.target.closest('[data-attachment-action]')?.dataset.attachmentAction;
        if (event.target.closest('.attachment-card-close')) {
          card.hidden = true;
          return;
        }
        if (action === 'copy-path') copyAttachmentText(card.dataset.path || '', 'Attachment path copied');
        if (action === 'copy-url') copyAttachmentText(card.dataset.url || '', 'Attachment URL copied');
        if (action === 'open-url' && card.dataset.url) window.open(card.dataset.url, '_blank', 'noopener');
      });
      // In-flow inside the shell: the card reserves height and pushes the
      // terminal instead of covering the top of the live surface.
      const shell = document.querySelector('.app-shell');
      const terminalContainer = shell?.querySelector('.terminal-container');
      if (shell && terminalContainer) shell.insertBefore(card, terminalContainer);
      else body.append(card);
    }
    card.dataset.path = attachment.path || '';
    card.dataset.url = attachment.url || '';
    card.querySelector('.attachment-card-name').textContent = `Attached ${file.name || 'file'}`;
    card.querySelector('[data-field="path"]').textContent = attachment.path || '';
    card.querySelector('[data-field="url"]').textContent = attachment.url || '';
    card.hidden = false;
    clearTimeout(attachmentCardTimer);
    attachmentCardTimer = window.setTimeout(() => { card.hidden = true; }, 15000);
  }

  const attachInput = document.createElement('input');
  attachInput.type = 'file';
  attachInput.multiple = true;
  attachInput.accept = 'image/*,.pdf,.txt,.json,.md,.zip';
  attachInput.hidden = true;
  body.append(attachInput);
  $('workspace-attach').onclick = () => attachInput.click();
  attachInput.onchange = async () => {
    const files = Array.from(attachInput.files || []);
    attachInput.value = '';
    for (const file of files) {
      try {
        const response = await fetch('/api/attachments', {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name || 'attachment') },
          body: file
        });
        const attachment = await response.json();
        if (!response.ok) throw new Error(attachment.error || `Upload failed (${response.status}).`);
        const quoted = `'${String(attachment.path).replace(/'/g, `'\\''`)}'`;
        T1.sendData?.(quoted + ' ');
        showAttachmentCard(attachment, file);
      } catch (error) {
        T1.toast?.(error.message || `Could not attach ${file.name}.`);
      }
    }
  };
  $('workspace-terminal').onclick = hide;
  $('hide-browser').onclick = hide;
  $('hide-browser-compact').onclick = hide;
  $('browser-share-toggle').onclick = toggleShare;
  $('browser-share-bottom').onclick = toggleShare;
  $('browser-chrome-toggle').onclick = () => setChromeCollapsed(true);
  $('browser-chrome-restore').onclick = () => setChromeCollapsed(false);
  setChromeCollapsed(chromeCollapsed, false);

  $('workspace-tools').setAttribute('aria-controls', 'workspace-drawer');
  $('workspace-tools').setAttribute('aria-expanded', 'false');
  drawer.addEventListener('close', () => $('workspace-tools').setAttribute('aria-expanded', 'false'));
  $('workspace-tools').onclick = () => {
    dockTrigger = $('workspace-tools');
    filterDrawer('');
    $('tool-filter').value = '';
    closeOtherDocks(drawer);
    if (!drawer.open) drawer.show();
    $('workspace-tools').setAttribute('aria-expanded', 'true');
    if (!isTouch()) $('tool-filter').focus();
  };
  $('drawer-close').onclick = () => drawer.close();
  drawer.addEventListener('click', (event) => {
    if (event.target === drawer) { drawer.close(); return; }
    const row = event.target.closest('.drawer-row');
    if (!row || row.classList.contains('drawer-font-row') || row.id === 'closeBtn') return;
    drawer.close();
  });
  drawer.addEventListener('click', (event) => {
    const close = event.target.closest('#closeBtn');
    if (!close) return;
    // "Close terminal" closes the shell this window is viewing. It goes
    // through the same confirmation as a chip's close control, and nowhere
    // else: a shell never ends without the person answering for it.
    event.preventDefault();
    event.stopPropagation();
    requestClose();
  }, true);
  $('tool-filter').oninput = (event) => filterDrawer(event.target.value);

  // Docked panels close with Escape, like any other surface-level affordance,
  // but the terminal underneath stays live and focused throughout.
  // Capture-phase: the docks are non-modal, so the terminal keeps focus and
  // xterm would otherwise consume Escape before this handler sees it.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const openPanel = [...document.querySelectorAll('dialog.workspace-drawer[open]')].pop();
    if (!openPanel) return;
    // The terminal and browser keep their keys. If focus is in a live surface,
    // Escape belongs to that surface; the dock is closed with its own control.
    // The rename field in the Sessions list works the same way: its Escape
    // cancels the rename, and the next Escape closes the list.
    if (event.target instanceof Element &&
        event.target.closest('.terminal-container, .browser-canvas, .session-row-input')) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = dockTrigger;
    dockTrigger = null;
    openPanel.close();
    if (trigger && trigger.isConnected && trigger.offsetParent !== null) trigger.focus();
    else $('workspace-tools')?.focus();
  }, true);

  $('browser-address').onsubmit = safe(async (event) => {
    event.preventDefault();
    let url = $('browser-url').value.trim();
    if (!url) return;
    if (!/^[a-z]+:/i.test(url)) {
      url = /\s/.test(url) || !/[.:]/.test(url)
        ? 'https://www.google.com/search?q=' + encodeURIComponent(url)
        : 'http://' + url;
    }
    setMessage('Loading page…');
    await action('navigate', { url });
    setMessage('Live browser on the terminal host.');
  });
  for (const name of ['back', 'forward', 'reload']) $('browser-' + name).onclick = safe(() => action(name));

  $('browser-share').onchange = safe(async (event) => {
    Object.assign(current, await api('/' + current.id + '/permission', 'POST', { permission: event.target.value }));
    updateBrowserState();
    setMessage(current.permission === 'private'
      ? 'Sharing revoked. Previous connection tokens no longer work.'
      : 'Access changed. Copy a new connection for your agent.');
  });
  $('browser-read').onclick = safe(async () => {
    if (!current) return;
    const data = await api('/' + current.id + '/content');
    const dialog = document.createElement('dialog');
    dialog.className = 'workspace-drawer';
    dialog.setAttribute('aria-label', 'Browser page text');
    const heading = document.createElement('h2');
    heading.textContent = data.title;
    const content = document.createElement('div');
    content.className = 'browser-reading';
    content.textContent = data.text;
    const close = document.createElement('button');
    close.textContent = 'Done';
    close.onclick = () => { dialog.close(); dialog.remove(); };
    // Escape and closeOtherDocks close the dialog without running close.onclick;
    // remove it on close so one-off docks do not accumulate in the DOM.
    dialog.addEventListener('close', () => dialog.remove());
    dialog.append(heading, close, content);
    body.append(dialog);
    dockTrigger = document.activeElement;
    closeOtherDocks(dialog);
    dialog.show();
    close.focus();
  });
  $('copy-agent').onclick = safe(async () => {
    const access = await api('/' + current.id + '/access');
    const connection = JSON.stringify({ ...access, endpoint: location.origin + access.endpoint });
    try {
      await navigator.clipboard.writeText(connection);
      setMessage('Connection copied. Paste it into your terminal agent.');
    } catch (_) {
      const dialog = document.createElement('dialog');
      dialog.className = 'workspace-drawer';
      dialog.setAttribute('aria-label', 'Agent connection');
      const label = document.createElement('p');
      label.textContent = 'Copy this connection into your terminal agent. Keep it private.';
      const field = document.createElement('textarea');
      field.value = connection;
      field.readOnly = true;
      field.setAttribute('aria-label', 'Agent connection');
      const done = document.createElement('button');
      done.textContent = 'Done';
      done.onclick = () => { dialog.close(); dialog.remove(); };
      dialog.addEventListener('close', () => dialog.remove());
      dialog.append(label, field, done);
      body.append(dialog);
      dockTrigger = document.activeElement;
      closeOtherDocks(dialog);
      dialog.show();
      field.select();
    }
  });
  $('close-browser').onclick = safe(() => closeTab(current));

  $('browser-frame').onclick = safe(async (event) => {
    const rect = event.target.getBoundingClientRect();
    await action('click', {
      x: (event.clientX - rect.left) * (current.width || 1280) / rect.width,
      y: (event.clientY - rect.top) * (current.height || 800) / rect.height
    });
  });
  $('browser-frame').onkeydown = safe(async (event) => {
    if (event.key === 'Tab') return;
    event.preventDefault();
    await action('key', { key: event.key === ' ' ? 'Space' : event.key });
  });
  $('browser-frame').addEventListener('wheel', safe(async (event) => {
    event.preventDefault();
    await action('scroll', { deltaY: event.deltaY, pointer: true });
  }), { passive: false });
  $('browser-type').onsubmit = safe(async (event) => {
    event.preventDefault();
    const input = event.target.querySelector('input');
    await action('type', { text: input.value });
    input.value = '';
  });
  $('browser-tab').onclick = safe(() => action('key', { key: 'Tab' }));
  $('browser-enter').onclick = safe(() => action('key', { key: 'Enter' }));

  let touchStart = null;
  $('browser-frame').addEventListener('touchstart', (event) => { touchStart = event.touches[0].clientY; }, { passive: true });
  $('browser-frame').addEventListener('touchend', safe(async (event) => {
    if (touchStart !== null) {
      const delta = touchStart - event.changedTouches[0].clientY;
      touchStart = null;
      if (Math.abs(delta) > 20) await action('scroll', { deltaY: delta, pointer: true });
    }
  }));

  // ── Terminal helper inputs, cursor, reduced motion, keybar ─────────────────
  const helperTextarea = document.querySelector('.xterm-helper-textarea');
  if (helperTextarea) helperTextarea.setAttribute('autocomplete', 'off');

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const applyTerminalMotion = () => {
    if (!T1.term) return;
    try {
      const term = T1.term;
      term.options.cursorBlink = !reduceMotion.matches;
      if (term.options.theme) {
        // Assign a new object so xterm repaints the cursor with the workspace token.
        term.options.theme = { ...term.options.theme, cursor: '#d6ad68', cursorAccent: '#14171b' };
      }
    } catch (_) { /* the terminal may be disposing during a reconnect */ }
  };
  applyTerminalMotion();
  reduceMotion.addEventListener?.('change', applyTerminalMotion);
  T1.onTermReady?.(() => { applyTerminalMotion(); setTimeout(applyTerminalMotion, 80); });
  document.getElementById('themeSelect')?.addEventListener('change', () => setTimeout(applyTerminalMotion, 0));

  const phoneKeybar = $('keybarIphone');
  if (phoneKeybar && !phoneKeybar.querySelector('.kb-keys-toggle')) {
    const group = phoneKeybar.querySelector('.kb-group');
    if (group) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'kb-key kb-keys-toggle';
      toggle.title = 'More control keys';
      toggle.setAttribute('aria-label', 'More control keys');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.innerHTML = icon('chevron');
      toggle.addEventListener('click', () => {
        const open = phoneKeybar.classList.toggle('keys-expanded');
        toggle.setAttribute('aria-expanded', String(open));
      });
      group.append(toggle);
    }
  }

  const syncKeyboardInset = () => {
    const viewport = window.visualViewport;
    const inset = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
    document.documentElement.style.setProperty('--keyboard-inset', `${Math.round(inset)}px`);
    body.classList.toggle('keyboard-open', inset > 80);
  };
  window.visualViewport?.addEventListener('resize', syncKeyboardInset);
  window.visualViewport?.addEventListener('scroll', syncKeyboardInset);
  syncKeyboardInset();

  $('workspace-server').textContent = location.host ? 'Local server · ' + location.host : 'Local server';

  // The voice feature appends its group after the key bar is built. Move it into
  // the tablet's second grid row so it keeps a stable slot.
  const ipadBar = $('keybarIpad');
  if (ipadBar) {
    const rows = [...ipadBar.querySelectorAll(':scope > .kb-grid-row')];
    if (rows.length) {
      for (const group of [...ipadBar.querySelectorAll(':scope > .kb-group')]) {
        group.dataset.kb = group.dataset.kb || 'voice';
        rows[rows.length - 1].append(group);
      }
    }
  }

  try {
    key = (await api('/bootstrap')).key;
    let pending = null;
    try {
      pending = JSON.parse(sessionStorage.getItem('townmouse.resume') || 'null');
      sessionStorage.removeItem('townmouse.resume');
    } catch (_) { /* storage blocked */ }
    const replay = Array.isArray(pending) ? pending : pending ? [pending] : [];
    let replayedTab = null;
    for (const request of replay) {
      if (!request || typeof request.path !== 'string' || request.path === '/bootstrap') continue;
      try {
        const result = await api(request.path, request.method || 'GET', request.data);
        if (request.method === 'POST' && request.path === '' && result?.id) replayedTab = result;
      } catch (_) { /* replay is best-effort */ }
    }
    tabs = await api();
    renderTabs();
    // Re-apply the visible half of a replayed "New tab" click: the mutation
    // alone created the tab server-side but left the browser surface hidden.
    if (replayedTab) await show(tabs.find((tab) => tab.id === replayedTab.id) || replayedTab);
  } catch (error) {
    if (!authRecovering && !authBlocked) setMessage(error.message);
  }
  // The browser view's picture is asked for by `show()` and `refresh()` and
  // then keeps streaming only while the view can be seen; nothing polls it on
  // a timer any more.
  // Reconcile the sidebar with the server so a crashed Chromium or a closed
  // context cannot leave a permanently stale tab.
  setInterval(async () => {
    try {
      tabs = await api();
      renderTabs();
    } catch (_) { /* the snapshot loop reports the outage */ }
  }, 5000);
  // The workspace chrome changes the header/keybar heights after the terminal's
  // first fit. Refit once the new layout has settled.
  requestAnimationFrame(() => { T1.fit?.(); window.dispatchEvent(new Event('resize')); });
  setTimeout(() => { T1.fit?.(); }, 200);

  // ── Phone chrome auto-collapse ─────────────────────────────────────────────
  // The terminal and browser are the product. On a phone, all chrome except the
  // bottom navigation collapses after seven seconds without a touch; the next
  // touch brings it back. The first touch on the content only wakes the chrome.
  const phoneChromeQuery = window.matchMedia('(max-width: 699px)');
  const CHROME_IDLE_MS = 7000;
  let chromeIdleTimer = null;

  function chromeIdleBlocked() {
    if (document.hidden) return true;
    if (document.querySelector('dialog[open]')) return true;
    const active = document.activeElement;
    return !!(active && active.matches('input, textarea, select, [contenteditable="true"]') &&
      !active.closest('.terminal-container'));
  }
  function clearChromeIdleTimer() {
    if (chromeIdleTimer) { clearTimeout(chromeIdleTimer); chromeIdleTimer = null; }
  }
  function refitAfterChromeChange() {
    requestAnimationFrame(() => { T1.fit?.(); window.dispatchEvent(new Event('resize')); });
  }
  function collapseChrome() {
    if (!phoneChromeQuery.matches || chromeIdleBlocked()) return;
    body.classList.add('chrome-idle');
    clearChromeIdleTimer();
    refitAfterChromeChange();
  }
  function wakeChrome() {
    if (body.classList.contains('chrome-idle')) {
      body.classList.remove('chrome-idle');
      refitAfterChromeChange();
    }
    scheduleChromeIdle();
  }
  function scheduleChromeIdle() {
    clearChromeIdleTimer();
    if (!phoneChromeQuery.matches) { body.classList.remove('chrome-idle'); return; }
    if (chromeIdleBlocked()) {
      if (!document.hidden) chromeIdleTimer = setTimeout(scheduleChromeIdle, 1000);
      return;
    }
    chromeIdleTimer = setTimeout(() => {
      chromeIdleTimer = null;
      if (chromeIdleBlocked()) scheduleChromeIdle();
      else collapseChrome();
    }, CHROME_IDLE_MS);
  }

  document.addEventListener('pointerdown', () => {
    // Waking the chrome must not eat the gesture: the same tap still reaches
    // the terminal or browser underneath. A second tap is not required.
    wakeChrome();
  }, { capture: true });
  document.addEventListener('keydown', () => wakeChrome(), { capture: true });
  document.addEventListener('input', () => wakeChrome(), { capture: true });
  document.addEventListener('focusin', () => { clearChromeIdleTimer(); scheduleChromeIdle(); });
  document.addEventListener('focusout', () => setTimeout(scheduleChromeIdle, 0));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearChromeIdleTimer();
    else scheduleChromeIdle();
  });
  phoneChromeQuery.addEventListener?.('change', () => {
    if (!phoneChromeQuery.matches) {
      body.classList.remove('chrome-idle');
      clearChromeIdleTimer();
    } else {
      scheduleChromeIdle();
    }
  });
  scheduleChromeIdle();

  window.__workspace = { ready: true };
}
