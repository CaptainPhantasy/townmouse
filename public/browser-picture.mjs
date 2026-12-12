/*
 * Pictures of a browser page for a person who is looking at it. Both screens
 * use this (a pane's picture on the pane surface, the Browser view on the
 * terminal surface), so the rules live in one place.
 *
 * - A view is "viewed" when a person can see it: the browser tab is showing
 *   (not hidden, not minimized) and the view has some area inside the window.
 * - While a view is viewed, one request waits on the server for the next
 *   picture, up to `waitMs`. A change is shown as it happens; a still page
 *   costs one small request per wait and sends no picture at all.
 * - While a view is not viewed, nothing is asked for, unless `idleMs` is set:
 *   then one request per interval keeps its title, address and page prompt
 *   current, and the server takes no picture for it.
 * - At most one request is in flight for a view. Becoming viewed asks at once.
 * - A request the server could not hold (all of its waiting slots were taken)
 *   is asked again after `retryMs`; a failed one after `failMs`.
 * - `ready`, when given, says whether there is a page to ask about at all.
 */

export function createViewedWatch(element, onChange) {
  let intersecting = false;
  let notified = false;
  const viewed = () => Boolean(element) && !document.hidden && intersecting;
  const notify = () => {
    const now = viewed();
    if (now === notified) return;
    notified = now;
    onChange(now);
  };
  let observer = null;
  if (element && typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        // Edge to edge with the window is not "some area inside it".
        const box = entry.intersectionRect;
        intersecting = entry.isIntersecting && box.width > 0 && box.height > 0;
      }
      notify();
    });
    observer.observe(element);
  } else {
    // Without the observer nothing better is known: assume the person can see it.
    intersecting = Boolean(element);
  }
  document.addEventListener('visibilitychange', notify);
  notify();
  return {
    viewed,
    stop() {
      if (observer) observer.disconnect();
      document.removeEventListener('visibilitychange', notify);
    }
  };
}

export function createPictureLoop({ request, apply, failure, viewed, ready = null, waitMs = 500, retryMs = 60, failMs = 1000, idleMs = null }) {
  let busy = false;
  let wanted = false;
  let held = false;
  let failed = false;
  let nextWait = waitMs;
  let timer = 0;
  let controller = null;
  let seq = 0;
  let source = '';
  let stopped = false;
  let started = 0;
  let ended = 0;
  const finished = [];

  function ask(delay = 0, wait = waitMs) {
    if (stopped) return;
    // Nothing to ask about (no page is open in the view, say): wait until asked again.
    if (ready && !ready()) return;
    nextWait = wait;
    if (busy) {
      wanted = true;
      return;
    }
    // A viewed view is never made to wait to be asked: the request itself
    // waits for the picture. Only the two back-offs are kept as they are.
    const until = viewed() && !failed ? Math.min(delay, retryMs) : delay;
    failed = false;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = 0; void poll(); }, Math.max(0, until));
  }

  async function poll() {
    if (stopped || busy) return;
    if (ready && !ready()) return;
    started += 1;
    busy = true;
    wanted = false;
    controller = new AbortController();
    const watching = viewed();
    let next = idleMs;
    try {
      const snapshot = await request({ watching, since: seq, waitMs: nextWait, signal: controller.signal });
      if (!snapshot) throw new Error('No answer from the browser.');
      if (stopped) return;
      const fresh = Boolean(snapshot.image) && (snapshot.id !== source || snapshot.seq !== seq);
      if (fresh) {
        source = snapshot.id || source;
        seq = Number(snapshot.seq) || 0;
      }
      held = snapshot.held !== false;
      apply(snapshot, fresh);
      // A server from before this change answers without `seq` and takes a
      // picture for every ask: with one, keep to the old pace of about a second.
      next = watching ? ('seq' in snapshot ? (held ? 0 : retryMs) : failMs) : idleMs;
    } catch (error) {
      if (stopped || controller.signal.aborted) return;
      failed = true;
      failure(error);
      next = watching ? failMs : idleMs;
    } finally {
      controller = null;
      busy = false;
      ended += 1;
      // `null`: not viewed means nothing is asked until the view is viewed again.
      if (next !== null) ask(wanted ? 0 : next, waitMs);
      else if (wanted && viewed()) ask(0, waitMs);
      for (const done of finished.splice(0)) done();
    }
  }

  const settle = () => new Promise((resolve) => {
    if (!busy && !timer) resolve();
    else finished.push(resolve);
  });

  return {
    ask,
    // Ask now and do not return before that request has been answered. Used
    // when the person has just acted on the page, or the view was just shown.
    async refresh(wait = waitMs) {
      if (stopped) return;
      if (busy) controller.abort(); // A request already waiting is superseded.
      await settle();
      ask(0, wait);
      await settle();
    },
    // The view can no longer be seen. A request that is waiting is let go at
    // once, so it does not hold one of the browser's few connections.
    unseen() {
      clearTimeout(timer);
      timer = 0;
      if (busy) controller.abort();
      else if (idleMs !== null) ask(idleMs);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = 0;
      if (controller) controller.abort();
    },
    since: () => seq
  };
}
