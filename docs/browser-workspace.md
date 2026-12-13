# Browser Workspace

## Or: The Browser Is Real, The Iframe Is Not

---

- **DOCUMENT CLASSIFICATION:** Technical / Moderate Chaos
- **DATE RECORDED:** 2026-11-15 — Late Enough To Be Useful
- **LOCATION:** The Garage, Brown County, Indiana
- **BEVERAGE:** Coffee that tastes like motor oil (fresh pot)
- **CURRENT STATE:** One Chromium engine, several opinions

---

Open **Browser** or the **+** in the tab strip to create an isolated Chromium
page on the terminal host. Enter a web address, search phrase, or localhost URL.
Navigation, clicking, typing, and scrolling happen in that real page,
independent of iframe policies. The iframe was a compromise. This is not that.

Each tab has its own cookie context. These are workspace browser tabs, not an
attachment to an existing Safari or Chrome profile. Browser audio, file
upload/download dialogs, extensions, and password-manager integration are not
provided by the image-based viewer.

## Pane workspace

Open `/panes.html` (or **Panes** in the sidebar) for the split workspace. Each
workspace tab holds up to four panes in a 2x2 grid; a pane is either a real PTY
terminal or a real browser page. The browser panes are rendered by the same
headless-browser backend as the single browser tab, and the terminal panes are
independent PTY sessions powered by the embedded TerminalOne engine.

An agent running in a terminal pane receives:

```text
TOWNMOUSE_API=http://127.0.0.1:<port>/api/panes
TOWNMOUSE_TOKEN=<workspace token>
TOWNMOUSE_TAB_ID=<this tab>
TOWNMOUSE_PANE_ID=<this pane>
TOWNMOUSE_PANES_CLI=<repo>/scripts/panes
```

So it can create tabs, add panes, open URLs, run commands, read output, and send
input natively. No connection code is copied between the browser and the
terminal. A pane the owner opened is Private to it until the owner gives View
only or Allow control; see "Whose pane is whose" in [panes.md](panes.md). The pane limits are 24 tabs, four panes per tab, 24 terminal panes, and
32 browser contexts. The full command list is in [panes.md](panes.md).

## Layouts

- **Desktop:** persistent sidebar, browser tabs in the sidebar, terminal and
  browser split horizontally when a browser is open. The separator is draggable
  left and right; the terminal keeps at least 320px and the browser at least
  420px.
- **Tablet:** labeled rail, browser tabs in a strip above the address bar,
  terminal and browser stacked vertically when a browser is open. The separator
  is draggable up and down between a 25% and 75% browser share.
- **Phone:** bottom navigation with Terminal, Browser, Agent, and Tools. One task
  surface is visible at a time. The terminal's on-screen keys are ten across,
  with a strip of further keys that opens on demand. Browser tabs and sharing controls live in the
  browser surface. The browser and terminal chrome is tightly padded. Nothing
  collapses on a timer; while typing in the terminal with the keyboard up, the
  terminal and its keys take the whole visible screen.

Three layouts, not one layout stretched until it apologizes.

## Sharing

Human tabs start Private. Select **Share** to open the sharing row at every
width; it starts closed so the page keeps the space. A **Collapse** control
removes every bar above the page and remembers the choice, leaving a slim strip
that names the page and brings the controls back. The mascot stays in the
navigation rail and no longer appears in the working area.

This is the **compatibility** path. For agent work, open `/panes.html`; the
orchestrator receives `TOWNMOUSE_API` and `scripts/panes` directly, with no
connection code to copy. If you are using the legacy single-browser flow, select
View only or Allow control, then Copy connection, and paste the connection JSON
into your terminal agent. Changing permission rotates the token; choosing Private immediately
rejects subsequent token requests. Commands already executing can finish.
Closing a tab destroys its context.

The supplied endpoint accepts a Bearer token in the `Authorization` header:

- `GET /content`: current URL, title, and visible text.
- `GET /snapshot`: current URL, title, and JPEG image in base64. A picture is
  taken for the caller there and then. (The owner's own page adds `watch`,
  `since` and `wait` to this; see "Pictures" below.)
- `POST /action` with JSON: `navigate` (url), `back`, `forward`, `reload`,
  `click` (x,y in the dimensions returned by `/snapshot`), `type` (text), `key`
  (Puppeteer key name), `scroll` (deltaY).

View tokens cannot invoke actions or change grants. Never paste the token into a
visited web page. A token is a key, and web pages are full of people who would
love a copy of your keys.

Choose **Agent** to create a separate context with control granted. Hide view
keeps the browser running headless. Reopen Agent to observe the same context.
Revoking access also works on the agent context.

## Pictures

How often the viewer is shown a new picture depends on whether a person can see
it. The viewer used to ask for one a second, for ever, whether or not anyone was
looking, and a click's picture arrived about a quarter of a second later.

- **Seen.** While the Browser view, or a browser pane, is on screen, a new
  picture arrives as the page changes: up to 30 a second for one view, and 48 a
  second across every view and pane together. The picture that follows a click,
  a key or a scroll is sent as soon as the page has drawn it. On the machine
  this was measured on, the server has it 5 to 20 ms after the action has
  returned; before, the viewer waited 120 to 220 ms on purpose and then a
  65 to 85 ms capture.
- **Not seen.** With the view hidden, the browser tab in the background, the
  window minimized, a pane scrolled out of the window, or a pane in a workspace
  tab that is not the active one, nothing is asked for. A pane that is on the
  active tab but out of view still reports its title, address and any page
  prompt every three seconds, and no picture is taken for that. Coming back
  into view brings a current picture at once.
- **Still.** A page that is not changing sends no picture at all, seen or not.

This is remote interaction, not a native browser DOM exposed to the viewer's
assistive technology. Agents can use `/content` for text. Keyboard Tab moves
through the workspace interface; the Send field, Tab, and Enter buttons
interact with page inputs.

How it works, for anyone changing it. The page keeps one request waiting on the
server for the next picture (up to half a second), so a change is delivered as
it happens and a still page costs one small request per wait. While such a
request has arrived in the last second and a half, the server has Chrome push a
picture each time the page repaints (`Page.startScreencast`); when none has,
the stream is stopped, whether or not the viewer said goodbye. Chrome sends its
next picture only once the last one is acknowledged (measured: about 1.05
pictures for each acknowledgement once running), and the server holds each
acknowledgement to one pane period and one all-panes period, which is what
keeps both ceilings. A pushed picture can have been taken at any moment,
including while the viewport changes, so it is accepted only if its own pixel
size is the viewport's; a picture taken on request still runs inside the
session queue, where it never meets a resize. The viewer's request is
`GET /snapshot?watch=1&since=<seq>&wait=<ms>` while seen (the answer carries
`changed`, `seq`, and the picture only when it is new) and `?watch=0` while not.
Without `watch` nothing changes for an agent: a picture is taken for it there
and then. An agent's `observe` is its own capture; it neither starts the stream
nor waits behind a viewer's pictures, and an agent at work is never taken for a
viewer. At most four viewer requests wait at the same time (the same share of a
browser's six connections per site that terminal streams allow); a fifth is
answered at once, or takes a picture if it has none yet, and asks again shortly.

`tests/browser-picture-rate.test.cjs` (in `npm test`) checks all of this against
the running app: pictures a second while seen against while the tab is hidden,
scrolled out of view, in another workspace tab or with the view hidden; nothing
sent for a still page; the two ceilings; and an agent's observation with and
without a viewer.

Localhost means the terminal server host, not the phone or tablet. HTTP and HTTPS
are supported; file URLs and embedded URL credentials are rejected.

## Agent control

The agent surface describes what it sees and what it did. It does not make an
agent guess from a picture alone, and it does not report success it cannot show.

- **Observations.** `GET /api/browser/:id/observe` returns a screenshot plus a
  label: observation id, capture time, viewport size, scroll offset, address,
  title, and a revision counter. `?elements=1` adds the controls.
- **Controls by identity.** `GET /api/browser/:id/elements` catalogs controls
  across every frame (including cross-origin iframes) and open shadow roots with
  role, accessible name, value, state, box, and a stable `ref` (`e12`). The ref
  is a DOM marker, not an index, so it survives unrelated re-renders.
- **Actions.** `POST /api/browser/:id/action` accepts `click`, `hover`, `drag`,
  `type`, `key`, `scroll`, `select`, `navigate`, `back`, `forward`, and `reload`,
  by `ref` or by coordinate. Key combinations such as `Alt+M` are supported;
  `type` with `replace: true` clears the field first.
- **Results.** Every action returns `status`: `completed`, `missing`,
  `wrong-kind`, `failed`, `stale`, or `unconfirmed`, plus the focused control and
  its value where useful. A coordinate cites the observation it came from; if
  the page's geometry moved, the action is refused with `409` and an instruction
  to look again.
- **Waiting.** `POST /api/browser/:id/wait` waits for an address, title, text,
  selector, or field value, always bounded by a timeout.
- **Scrolling.** `scroll` with a ref or selector scrolls that element's own
  scroll box; without one it scrolls the page deliberately.
- **Sizing.** `POST /api/browser/:id/sizing` with `mode: fixed` locks the page
  viewport so the owner's viewer scales the picture instead of rearranging the
  page. `mode: fit` restores the old behaviour.

The project's test suite exercises these against a real browser; the suite is
not part of the installed package.

## Runtime and trust

Browser panes drive a real Chrome with its own profile directory. Engine
resolution is `TERMINALONE_CHROME`, then `TOWNMOUSE_CHROME_APP`, then an
installed Chrome, Chromium, Edge or Brave, then Puppeteer's downloaded build.
The installed browser wins because the download is Chrome for Testing: its own
fingerprint, no profile history, and the build sites flag first. Puppeteer stays
a production dependency for that fallback.

The existing loopback listener and request-origin checks protect workspace
routes. User control keys stay in page memory and are never embedded in page
URLs. API responses use no-store. At most 32 browser contexts can remain open.

Grants protect cooperative API clients, not hostile processes that already have
unrestricted access to the host shell or the browser owner's application. The
local server has the user's existing authority. Keep remote access behind the
existing authenticated proxy in [PACKAGING.md](PACKAGING.md).

Sessions and grants are in memory; a restart closes open tabs and revokes grants.
The browser profile itself is saved: `~/Library/Application Support/Townmouse/browser-profile`
on macOS, `~/.local/share/townmouse/browser-profile` on Linux, or wherever
`TOWNMOUSE_CHROME_PROFILE` points. That directory holds live session cookies.
Treat it as a secret and keep it out of repositories, backups and evidence.

The separate profile is what keeps this instance independent. Chrome is one
instance per profile directory, so this browser runs beside the operator's own
Chrome — different process, different cookies — and never opens, reuses or
closes the operator's profile. The browser is visible by default so a person can
watch, sign in, or take over; `TOWNMOUSE_CHROME_HEADLESS=1` runs it without a
window, and CI sets that itself. A host with no display — a container, a CI
runner, a headless server — chooses the windowless mode too, because a visible
browser cannot start there.

Agent tabs keep their logins. An isolated context writes nothing to the profile,
so the agent's cookies are saved to `agent-session.json` in the profile directory
when a tab closes and restored into each new agent tab. Human tabs are never
saved from that file and never seeded by it, so they stay private.

One server owns the browser for a profile. A second server on the same account
takes a profile suffixed with its port instead of attaching to a browser another
live server is using, so stopping one server cannot close the other's panes.

Screenshot polling does not raise a headed window. Panes are captured in the
background, so the browser cannot take focus from the operator about once a
second while they are signing in or reading.

## Validation

`npm run test:workspace` starts the workspace and its own local preview site,
then exercises terminal input, tabs, sharing, revocation, the agent browser,
hidden-agent navigation, reduced motion, and the phone, tablet, and desktop
layouts. It captures evidence at 393×852, 820×1180, 1440×900, and 1920×1080.
`tests/browser-picture-rate.test.cjs` covers the picture rate described under
"Pictures".

[DESIGN.md](../DESIGN.md) lists the five named motions and the device-specific
structures.

```text
┌──────────────────────────────────────────────────────────┐
│  DOCUMENT METADATA                                        │
├──────────────────────────────────────────────────────────┤
│  Classification:   Technical / Browser Workspace          │
│  Cat Supervision:  Bella, asleep on the tab strip         │
│  "I Don't Suck":   PASS                                   │
│  Corporate Feelings: HURT (intended)                      │
└──────────────────────────────────────────────────────────┘
```

**DOCUMENT ENDS**

*— Workspace, Floyd's Labs*
*The Garage — Brown County, Indiana*
*"A browser tab should be a browser, not a JPEG with a dream."*
