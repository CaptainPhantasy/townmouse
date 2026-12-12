/**
 * Status metrics — enhances the footer with latency (round-trip via a small
 * heartbeat), connection uptime, and an explicit shell indicator.
 *
 * ShellFish parity: detailed connection status and session metadata.
 */
export function init(T1) {
  const footerMeta = document.getElementById('footerMeta');
  const sessionInfo = document.getElementById('sessionInfo');
  if (!footerMeta || !sessionInfo) return;

  let connectedAt = 0;
  let rttMs = null;
  let currentCommand = '';
  let currentCwd = '';
  let lastFooterText = '';
  let ignoreNextMutation = false;

  function formatDuration(ms) {
    if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    return `${h}h ${m}m`;
  }

  // With no shell open the footer says so (the page script sets it) and is
  // left alone: there is no shell to describe and no latency worth showing,
  // even though the page still holds a shell-less connection.
  const noShell = () => window.__terminalOne?.sessionView?.()?.state === 'ended';

  function updateFooter() {
    if (noShell()) return;
    const parts = [];
    if (currentCommand) parts.push(currentCommand);
    if (currentCwd) parts.push(currentCwd);
    if (connectedAt) {
      parts.push(`up ${formatDuration(Date.now() - connectedAt)}`);
    }
    if (rttMs != null) {
      parts.push(`latency ${rttMs.toFixed(0)}ms`);
    }
    const text = parts.join(' · ');
    if (!text) return;
    if (text !== lastFooterText) {
      lastFooterText = text;
      ignoreNextMutation = true;
      footerMeta.textContent = text;
    }
  }

  window.addEventListener('t1:session-ready', (event) => {
    currentCommand = event.detail?.command || '';
    currentCwd = event.detail?.cwd || '';
    connectedAt = Date.now();
    updateFooter();
  });
  // The first `ready` can arrive before this module loads. Start from the
  // session the page already has, instead of waiting for an event that has
  // been and gone: without this the first latency tick replaced the shell and
  // folder in the footer with the latency alone.
  const started = window.__terminalOne?.sessionView?.();
  if (started && started.state === 'live' && started.current) {
    currentCommand = started.current.command || '';
    currentCwd = started.current.cwd || '';
    connectedAt = Date.now();
  }

  // Track connection events from the global status text.
  const statusEl = document.getElementById('status');
  if (statusEl) {
    const observer = new MutationObserver(() => {
      const text = statusEl.textContent || '';
      if (text.includes('Connected') && !connectedAt) {
        connectedAt = Date.now();
      } else if (text.includes('Disconnected') || text.includes('Closed') || text.includes('Exited')) {
        connectedAt = 0;
        rttMs = null;
      } else if (text.includes('No shell')) {
        // No shell is open, so there is no shell for the footer to describe.
        connectedAt = 0;
        rttMs = null;
        currentCommand = '';
        currentCwd = '';
      }
      updateFooter();
    });
    observer.observe(statusEl, { childList: true, subtree: true });
  }

  // Update shell/cwd/command from the footer text set by the server.
  const footerObserver = new MutationObserver(() => {
    if (ignoreNextMutation) { ignoreNextMutation = false; return; }
    const text = footerMeta.textContent || '';
    const shellMatch = text.match(/^([\w\-.]+)\s*·\s*(.*)/);
    if (shellMatch) {
      currentCommand = shellMatch[1];
      currentCwd = shellMatch[2];
    } else if (text && text !== 'Your shell, in focus') {
      currentCwd = text;
    }
    updateFooter();
  });
  footerObserver.observe(footerMeta, { childList: true });

  // Lightweight latency probe: send a no-op ping every 10s when connected.
  let pingInFlight = false;
  setInterval(() => {
    if (pingInFlight) return;
    if (noShell()) return;
    const ws = T1.ws || window.__terminalOne?.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const start = performance.now();
      pingInFlight = true;
      const handler = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'pong') {
            ws.removeEventListener('message', handler);
            clearTimeout(timeout);
            pingInFlight = false;
            rttMs = performance.now() - start;
            updateFooter();
          }
        } catch (_) {}
      };
      const timeout = setTimeout(() => {
        ws.removeEventListener('message', handler);
        pingInFlight = false;
      }, 5_000);
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ type: 'ping' }));
    }
  }, 10_000);

  updateFooter();
}
