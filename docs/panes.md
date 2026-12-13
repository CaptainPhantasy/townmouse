# Pane Workspace

## Or: Four Panes, One Token, Zero Connection Codes To Copy

---

- **DOCUMENT CLASSIFICATION:** Technical / Moderate Chaos
- **DATE RECORDED:** 2026-11-15 — Late Enough To Be Useful
- **LOCATION:** The Garage, Brown County, Indiana
- **BEVERAGE:** Coffee that tastes like motor oil (fresh pot)
- **CURRENT STATE:** Four panes open, one agent asking for a fifth

---

Open `/panes.html`, `/panes`, or **Panes** in the workspace sidebar. This is the
agent-first surface: a workspace tab holds one to four panes, and each pane is
either a live PTY terminal or a live headless-browser page. Tabs are created by
the human or by the orchestrator, and every tab can hold a different mix.

On first start, with no saved workspace, the pane surface seeds one tab with a
terminal pane titled **Orchestrator**. That is a real PTY of its own — a second
shell alongside the standard terminal view — created by the same server process,
not a second application instance. It is intentional: the workspace opens with a
place for the orchestrator to work. Keep it. It is an agent's pane: an agent can
report and run from inside it from the first moment.

The terminal panes are real PTYs from the embedded TerminalOne engine. The
browser panes are real Chromium pages rendered by the server. Neither one is a
screenshot pretending to be a workspace.

The server caps the workspace at 24 tabs, four panes per tab, and 24 terminal
panes. The browser runtime caps open browser contexts at 32. The state response
carries `maxTabs`, `maxPanesPerTab`, and `maxTerminalPanes`. The caps exist so a
runaway agent runs out of room before it runs the machine out of memory.

## Human

- **Tabs** button in the bottom bar: list, switch, create, and close workspace
  tabs.
- **Menu**: add a terminal or browser pane to the active tab, or create a tab.
- **Keyboard**: focus the active terminal; in a browser pane it focuses the
  page-type field.
- Drag a divider to resize panes, use Arrow/Home/End while a divider is focused,
  or double-click it to reset. Ratios are remembered per tab.
- On a touch screen a terminal pane has on-screen keys above the workspace
  bar: Esc, Tab, arrows, Ctrl, Alt and Shift (one tap for the next key, two to
  lock; they apply to typed letters too), and a strip with paste, copy,
  Home/End, PgUp/PgDn, twenty Ctrl chords, F1 to F12, symbols and keys you
  define. Ctrl then c, or the ^C key, sends SIGINT. A browser pane has a short
  row of page keys instead.
- Right-click or long-press a terminal for Copy, Paste, Select all, Clear, and
  Reader. Reader is a word-wrapped transcript; the live pane remains a cell
  grid. Menu also has smaller/larger text, and a shortcut sheet.
- Closing a pane or tab asks first. An answerable `alert`/`confirm`/`prompt`
  appears as a card; a forgotten dialog is dismissed after 30 seconds.
- **Agent access** is in the header of every pane you open: **Private**,
  **View only**, or **Allow control**. These are the browser tab's three levels,
  in the same words. Yours start Private. Change it there when you want an agent
  to look at a pane or to drive it; setting it back to Private ends what an
  agent was doing on that pane at once: its view of the output closes and a
  command it was waiting on stops. An agent's ask appears under the header of
  the pane it is about, with its reason, and is answered there: Not now, View
  only, Allow control. An ask waits five minutes and then clears itself. A pane
  an agent opened carries its "agent" mark instead and has no control; anything
  typed into one of those is readable by agents.
- Browser panes accept clicks, wheel scrolling, typing, Back, Forward, Reload,
  and an address. The browser is a real Chromium page rendered by the server,
  and its viewport reflows to the pane's actual size.
- Drop or paste files/images onto a terminal pane. The file is uploaded once
  into the state directory's `attachments/<YYYYMMDD>/` tree (25 MB per request,
  2,000 files / 512 MB per day) and a shell-quoted absolute path is inserted
  into the PTY. The terminal never receives a base64 stream. An attachment card
  shows the path and URL with Copy/Open actions; dropping onto a browser pane
  opens the loopback URL instead. Buckets older than
  `TOWNMOUSE_ATTACHMENT_RETENTION_DAYS` (default 30) move to
  `attachments-archive` instead of being deleted.

## Agent

Each terminal pane is spawned with:

```text
TOWNMOUSE_API=http://127.0.0.1:<port>/api/panes
TOWNMOUSE_TOKEN=<workspace token>
TOWNMOUSE_TAB_ID=<this tab>
TOWNMOUSE_PANE_ID=<this pane>
TOWNMOUSE_PANES_CLI=<repo>/scripts/panes
```

No code is copied between the browser and the terminal. Run the CLI directly:

```sh
"$TOWNMOUSE_PANES_CLI" state
"$TOWNMOUSE_PANES_CLI" tab list
"$TOWNMOUSE_PANES_CLI" tab create --title "Second workspace"
"$TOWNMOUSE_PANES_CLI" tab close <tab-id>
"$TOWNMOUSE_PANES_CLI" pane create --tab <tab-id> --kind terminal
"$TOWNMOUSE_PANES_CLI" pane create --kind browser --url https://example.com
"$TOWNMOUSE_PANES_CLI" pane url <pane-id> https://example.com
"$TOWNMOUSE_PANES_CLI" pane run <pane-id> "npm test"
"$TOWNMOUSE_PANES_CLI" pane input <pane-id> "echo hello"
"$TOWNMOUSE_PANES_CLI" pane send-text <pane-id> "multi-line prompt"
"$TOWNMOUSE_PANES_CLI" pane keys <pane-id> ctrl+c
"$TOWNMOUSE_PANES_CLI" pane wait <pane-id> --match "PASS" --timeout 60000
"$TOWNMOUSE_PANES_CLI" pane status <pane-id> --state blocked --message "approval?"
"$TOWNMOUSE_PANES_CLI" pane dialog <pane-id> --accept
"$TOWNMOUSE_PANES_CLI" pane read <pane-id> --lines 120
"$TOWNMOUSE_PANES_CLI" pane close <pane-id>
"$TOWNMOUSE_PANES_CLI" pane request <pane-id> --level control --message "why"
"$TOWNMOUSE_PANES_CLI" attach ./screenshot.png --pane <pane-id>
"$TOWNMOUSE_PANES_CLI" active --tab <tab-id> --pane <pane-id>
```

### Whose pane is whose

The server decides whose pane or tab it is from the key that asks, and never
from a field in the request. A pane you open through the CLI or the API, with
the workspace token, is an agent's pane: every agent can read and drive it. So
is the seeded Orchestrator pane. A pane the owner opens from the page is the
owner's, and to you it is exactly what the owner has given:

| The owner gives | You can |
|---|---|
| **Private** (always at first) | See only that the pane exists and what you have on it. Its title, address, folder and output are not sent to you. |
| **View only** | Read it: the terminal's text and output stream, a job's result, the page's picture, controls and text, and waits. |
| **Allow control** | View only, and also type, press keys, run commands and jobs, report a status, open an address, act on the page, answer a page dialog and set the page's size. |

On the owner's pane, whatever you were given, you cannot close it, resize it,
move it, bring it forward, close a tab that holds it, or change what an agent
may do on it. Those stay the owner's.

Every pane in `panes state` carries `createdBy` (whose it is: `human` or
`agent`), `agentAccess` (what you have: `level` and `label`), and
`accessRequest` (an ask of yours that is waiting). A Private pane of the
owner's appears as an empty shape with `redacted: true`. A refusal is a 403
with a `code` (`PANE_PRIVATE`, `PANE_VIEW_ONLY` or `OWNER_ONLY`) and a message
that names the command to ask for more:

```sh
"$TOWNMOUSE_PANES_CLI" pane request <pane-id> --level view|control [--message TEXT] [--timeout MS] [--no-wait]
"$TOWNMOUSE_PANES_CLI" pane request <pane-id> --cancel
```

The ask is shown on that pane with your message. The command waits for the
answer, two minutes unless `--timeout` says otherwise: exit 0 when the owner
gives access, 3 while it is still waiting (run it again to keep waiting), 5
when the owner says Not now. `--no-wait` returns at once and prints the waiting
ask; `--cancel` withdraws it. One ask waits per pane; an unanswered ask clears
after five minutes; after Not now the pane cannot be asked about for five
minutes. Asking for a level the owner has already given is answered
`ALREADY_GRANTED`: there is nothing to ask for.

To show the owner one of your own panes, report it with `pane status` and bring
that pane forward with `panes active --tab <tab-id> --pane <pane-id>`.

The owner's key is never handed to you. It goes only to the owner's page,
opened in a browser, and only to that page's own request; a program making
ordinary requests is refused and told the steps above. These levels hold
against an agent's own key: the `panes` command, and the token in a pane's
environment. They do not hold against a program on the same Mac that presents
itself as the owner's page, by sending a browser's navigation details on
purpose. That is what the next stage, agents separated from the owner, is for.

No password field's value ever reaches you. A catalog, the result of a click or
of typing, and the report of the focused element all return `null` with
`redacted: true` for one, on the pane workspace and on the single-browser
workspace alike, and `pane browser wait --value` on a password field is refused.
Typing into the field works; only what comes back is withheld.

### Instruction sheet

`panes guide` (or `GET /api/panes/guide`) prints the sheet an agent receives on
connect: every tool, what it needs, what it returns, and — separately — which
capabilities this connection has and has not been granted. It describes
permissions; it does not enlarge them.

### Pane ids default to the current pane

Inside a pane, the pane id can be omitted. The CLI recognises a real id by shape
(`p_…`) and otherwise falls back to `TOWNMOUSE_PANE_ID`, so `panes pane read` and
`panes pane browser click` work with no argument.

### Tracked commands

`pane run` types a line into the interactive terminal and returns recent output.
That does **not** prove the command finished. For ordinary, non-interactive
commands use a tracked job:

```sh
"$TOWNMOUSE_PANES_CLI" pane exec -- "npm test"        # waits, returns exit code
"$TOWNMOUSE_PANES_CLI" pane exec --no-wait -- "make"   # returns a job id
"$TOWNMOUSE_PANES_CLI" pane job <job-id>               # poll it
```

A job reports `status` (`running` | `completed` | `failed`), `exitCode`,
`signal`, `stdout`, `stderr`, and truncation flags. Keep the interactive
terminal for programs such as `dlaude` that stay open and wait for input.

### Clean and raw terminal text

`pane read` renders screen text (`replayTranscript`) so escape codes do not
clutter the output, and `--raw` returns the original terminal data. Both modes
report `offset`, `bufferStart`, and a `truncated` flag.

### Browser control

```sh
"$TOWNMOUSE_PANES_CLI" pane browser observe --elements        # labelled screenshot + controls
"$TOWNMOUSE_PANES_CLI" pane browser elements                  # controls only
"$TOWNMOUSE_PANES_CLI" pane browser click --ref e12
"$TOWNMOUSE_PANES_CLI" pane browser click --x 300 --y 200 --observation 42
"$TOWNMOUSE_PANES_CLI" pane browser type --ref e12 --replace "café 東京"
"$TOWNMOUSE_PANES_CLI" pane browser key Alt+M
"$TOWNMOUSE_PANES_CLI" pane browser hover --ref e12
"$TOWNMOUSE_PANES_CLI" pane browser drag --from-ref e12 --to-ref e15
"$TOWNMOUSE_PANES_CLI" pane browser scroll --ref e12 --dy 400
"$TOWNMOUSE_PANES_CLI" pane browser select --ref e12 --value blue
"$TOWNMOUSE_PANES_CLI" pane browser navigate https://example.com
"$TOWNMOUSE_PANES_CLI" pane browser wait --text "Saved" --timeout 10000
"$TOWNMOUSE_PANES_CLI" pane browser sizing fixed --width 1280 --height 800
```

Controls are identified by role and name, including inside cross-origin frames
and open shadow roots. Each action returns a `status` (`completed`, `missing`,
`wrong-kind`, `failed`, `stale`, `unconfirmed`); a coordinate used with a stale
`--observation` is refused with exit code 4 and a message to look again. Every
wait is bounded. In `fixed` sizing the owner's viewer scales the picture instead
of rearranging the page.

None of this depends on whether anyone is looking at the pane. The owner's view
of a browser pane is pictured up to 30 times a second while the pane is on
screen and the page is changing, and not at all while it cannot be seen; that
is described under "Pictures" in
[browser-workspace.md](browser-workspace.md). An agent's `observe` is its own
capture: it does not start that stream, it is not made to wait behind it, and
an agent at work is never taken for a viewer.

`pane create` defaults to `TOWNMOUSE_TAB_ID` when `--tab` is omitted. It also
accepts `--cwd` and `--title`. `tab create` accepts `--activate` when the new
tab should become active; without it, the CLI creates the tab without moving the
active tab. The orchestrator can create as many tabs as the server allows; each
tab holds up to four panes. A single tab can be all terminals, all browsers, or
any mix.

`pane url` requires a browser pane. `pane run` writes the command with a newline
and returns the last 4,000 characters of output after its wait, flagged
`confirmed: false` because typing a line is not proof the command finished; use
`pane exec` for a tracked job. `pane input` writes raw text and does not append a
newline. Both `pane run` and `pane input` require a terminal pane.

`pane send-text` preserves literal text and wraps it in bracketed-paste markers
by default; pass `--raw` to opt out. `pane keys` accepts logical names including
`enter`, `esc`, `tab`, `ctrl+c`, `alt+x`, and arrows. `pane wait` long-polls for
plain text, a regex, an idle interval, or an agent-reported state, and returns
the matching output with `offset` and `elapsedMs`; the server caps a wait at 120
seconds. Regex patterns run in a worker thread with a 500 ms deadline, so a
pattern that backtracks pathologically is terminated and refused instead of
stalling the server; patterns are capped at 200 characters. `pane status` records
`working`, `blocked`, `idle`, `done`, or `unknown`
with an optional message; the pane header colors the badge and state responses
carry `lastOutputAt`, `idleMs`, `exitCode`, and `exitSignal`. `pane dialog`
answers a waiting page dialog. `attach` uploads a file with the scoped pane token
and prints `path`, `url`, `localUrl`, and `relativeUrl`; use `--pane` to insert
the quoted path as well. Pane order is changed with
`POST /api/panes/tabs/<tab-id>/reorder` (`paneId`, `index`), or on the client by
dragging a pane header or Alt+Shift+Arrow.

The CLI reads `TOWNMOUSE_API` and `TOWNMOUSE_TOKEN` from the environment and
falls back to `~/.townmouse/pane-token` when the token is absent. It sends the
token in `X-Townmouse-Token`; the API also accepts `Authorization: Bearer
<token>`. The owner's page sends a key of its own in `X-Townmouse-Owner`
instead. The server reads who is asking from the key alone: the workspace token
is an agent, the page key is the owner, and anything else is a 403 with the code
`UNKNOWN_KEY`. `createdBy` in a request body is ignored; older clients still
send it, and a current server reaches the same answer from the key.

### Shell sessions

The shells in the owner's terminal row (`/`, the terminal screen) answer under
`/api/sessions`, with the same token:

```sh
"$TOWNMOUSE_PANES_CLI" session list
"$TOWNMOUSE_PANES_CLI" session create [--name TEXT] [--cwd PATH] [--activate]
"$TOWNMOUSE_PANES_CLI" session rename <session> --name TEXT
"$TOWNMOUSE_PANES_CLI" session activate <session>
"$TOWNMOUSE_PANES_CLI" session close <session>
```

A shell belongs to whoever started it, as a pane does. These commands reach
the shells agents started. A `<session>` is its name, its full id, or the
first eight or more characters of its id, among the shells `session list`
shows you. A start of an id that matches more than one of them is refused,
and so is a name that is not among them: one of the owner's shells comes back
as not found.

`session list` returns the shells agents started, in the owner's row order:
its `id`, `name`, `command`, `cwd`, when it was started and last viewed, how
many windows are viewing it (`viewers`), and whether it is the one the owner
is viewing (`active`). Of the owner's own shells it says only how many there
are: `ownerStarted`, beside the limit (`max`). `activeSessionId` names the
shell the owner looked at last when that is one of yours; while the owner is
looking at one of their own it is null, and so is `activation`.

`session create` starts a shell nobody is viewing. The key that asks decides
whose it is: an agent's key makes it an agent's shell, and `createdBy` in the
request is ignored. It appears in the owner's row at once and does not change
which shell the owner is looking at, unless `--activate` is passed. `--cwd`
must be an existing directory; `--name` is at most 40 characters and no two
shells share one. `session rename` gives one of your shells a name the owner
can read. `session close` ends one of your shells and anything running in it;
a window that was viewing it moves to another shell and says so. It cannot be
undone. On a shell the owner started, renaming, showing and closing are the
owner's alone: an agent is refused with 403 `OWNER_ONLY` and the shell is left
as it was.

`session activate` is the one action that moves the owner's view: every open
Townmouse terminal window shows that shell, when it is one of yours. The
ground rule applies: use it when the owner asked to see that shell.

A shell keeps running after you stop looking at it, until it is closed or the
app stops, and at most ten run at once. When you hold a shell you may close, a
refused `create` says to close one first. When you hold none, it says that
every session is in use and how many of them the owner started. Close the
shells you start.

## Wire facts

- Terminal output is an SSE stream at
  `GET /api/panes/panes/<pane-id>/stream?since=<offset>` with
  `Content-Type: text/event-stream`. Each event's JSON payload carries `data` and
  `offset`; the initial replay also reports `exited`. The server keeps the last
  200,000 characters of output and replays from `since`. It sends a `: ping`
  comment every 15 seconds.
- If the stream drops, the client falls back to polling
  `GET /api/panes/panes/<pane-id>/read?since=<offset>` every 180 ms. A dropped
  stream is not a dead terminal.
- Terminal input is batched by the client: keystrokes and pastes are coalesced
  for 12 ms, and at most one `POST /api/panes/panes/<pane-id>/input` is in
  flight. Payloads over 24,000 characters are split into sequential chunks so
  each request stays under the JSON body limit; order is preserved. A burst of
  typing arrives as one ordered request, which is the difference between smooth
  and jittery when the agent is also producing output.
- Resize is `POST /api/panes/panes/<pane-id>/resize`. Terminal columns are
  clamped to 20-400 and rows to 5-200. Browser panes set a viewport clamped to
  320-1920 by 240-1200.
- A browser pane's picture is `GET /api/panes/panes/<pane-id>/browser/snapshot`.
  Without query parameters a picture is taken for the caller there and then
  (an agent's `observe` takes its own, separately). The owner's page sends
  `watch=1&since=<seq>&wait=<ms>` while the pane is on screen (the request waits
  up to `wait` ms for the next picture; the answer carries `changed` and `seq`,
  and a picture only when there is a new one) and `watch=0` while the pane
  cannot be seen (title, address and page prompt only, no picture).
- `POST /api/panes/panes/<pane-id>/start` spawns a deferred terminal at the
  measured cols/rows; the UI creates terminals with `start:false` so the first
  prompt is laid out at the visible width.
- At most four terminal SSE streams are open at once; additional panes use the
  polling fallback so input and state requests keep an HTTP connection. If a
  reader stops draining, the server ends its stream instead of buffering output
  without limit.
- `POST /api/panes/panes/<pane-id>/keys` writes named keys; `GET .../wait`
  supports `match`, `regex`, `idleMs`, and `state`; `POST .../status` records
  agent lifecycle; `POST .../browser/dialog` answers a page dialog.
- State includes an `epoch` minted per server boot and `restored`. After a
  restart the client keeps tabs, pane kinds, titles, cwd, and browser URLs but
  warns that terminal scrollback and running jobs are gone.
- Owner bootstrap (`GET /api/panes/bootstrap`) answers only the owner's page.
  It takes the HttpOnly owner cookie, which is minted only when an owner page
  is reached by a navigation (`Sec-Fetch-Mode: navigate`, which a browser sets
  and a plain HTTP client does not), and requires the mark of the page's own
  request (`Sec-Fetch-Site: same-origin`; an absent value is refused). Anything
  else is a 403 with a code: `OWNER_PAGE_REQUIRED`, `NOT_FROM_OWNER_PAGE` or
  `AGENT_TOKEN`, each with a message that names what an agent does instead. A
  pane token receives 403 there; the token is accepted by the pane API, by
  attachment uploads and by the shell-session API. The single-browser workspace's bootstrap
  (`GET /api/browser/bootstrap`) is guarded the same way. The bootstrap hands
  the page its key (`ownerKey`), which lives for one server run and is never
  written to disk. When the server restarts the page's key stops working; the
  page sees `UNKNOWN_KEY`, renews its key through the cookie, and reloads once
  if the cookie has gone too.
- Every state answer is numbered (`seq`). The page ignores an answer older
  than the one it has, so a change the person just made cannot flash back.
- Grants are held in memory. A saved workspace records whose pane is whose, so
  an agent's pane is still the agent's after a restart, while one of the
  owner's comes back Private.
- Shell sessions: `GET /api/sessions` returns `{ epoch, sessions, activeSessionId,
  max, activation }` to the owner. An agent gets the same shape holding only
  the shells agents started, plus `ownerStarted`, the count of the owner's.
  `POST /api/sessions` takes `{ name?, cwd?, activate? }` and answers 200 with
  the session, 409 `SESSION_LIMIT` at the cap or `NAME_IN_USE` for a name in
  use, 400 for a name or folder that cannot be used. Who started it is read
  from the key; `createdBy` in the body is ignored.
  `PATCH /api/sessions/<id>` takes `{ name }`. `POST /api/sessions/<id>/activate`
  answers `{ activated, windows }`. `DELETE /api/sessions/<id>` answers
  `{ closed, ...state }`. For an agent, those three on a shell the owner
  started are 403 `OWNER_ONLY`. An unknown session is 404 `SESSION_NOT_FOUND`. `epoch` is minted per app
  run; a different one means the app was restarted. The owner's page drives the
  same actions over its own WebSocket and is sent the list on every change, so
  the row, the list and this API are one list. `GET /health` counts the same
  shells in `sessions`.

### What an agent may call on one of the owner's panes

Every route under `/api/panes` is open to the owner. For an agent:

| Route | Private | View only | Allow control |
|---|---|---|---|
| `GET /state`, `GET /guide` | Yes (the owner's Private panes as empty shapes) | Yes | Yes |
| `POST /tabs`, `POST /tabs/:id/panes` (opening a pane of the agent's own) | Yes | Yes | Yes |
| `GET /panes/:id/text`, `/read`, `/stream`, `/wait`, `/jobs/:jobId` | 403 `PANE_PRIVATE` | Yes | Yes |
| `GET /panes/:id/browser/snapshot`, `/observe`, `/elements`, `/content`; `POST /panes/:id/browser/wait` | 403 `PANE_PRIVATE` | Yes | Yes |
| `POST /panes/:id/input`, `/keys`, `/command`, `/jobs`, `/status`, `/start`, `/url` | 403 `PANE_PRIVATE` | 403 `PANE_VIEW_ONLY` | Yes |
| `POST /panes/:id/browser/action`, `/reopen`, `/dialog`, `/sizing`; `DELETE /panes/:id/jobs/:jobId` | 403 `PANE_PRIVATE` | 403 `PANE_VIEW_ONLY` | Yes |
| `POST /panes/:id/resize`, `DELETE /panes/:id` | 403 `OWNER_ONLY` | 403 `OWNER_ONLY` | 403 `OWNER_ONLY` |
| `POST /tabs/:id/reorder` moving it; `POST /active` bringing it, or a tab of only the owner's panes, forward; `DELETE /tabs/:id` for a tab holding one | 403 `OWNER_ONLY` | 403 `OWNER_ONLY` | 403 `OWNER_ONLY` |
| `POST /panes/:id/permission` | 403 `OWNER_ONLY` | 403 `OWNER_ONLY` | 403 `OWNER_ONLY` |
| `POST /panes/:id/request-access` | Asks | Asks, for what is missing | 409 `ALREADY_GRANTED` |
| `DELETE /panes/:id/request-access` | Withdraws the agent's ask | Withdraws the agent's ask | Withdraws the agent's ask |

On a pane an agent opened, every route above answers the agent. Each check is
made before the work and again after it, and a level lowered while a stream,
a wait or a queued action is in flight ends it. On the owner's pane the owner
sets the level with `POST /api/panes/panes/<id>/permission` (`private`,
`view` or `control`), and answers or dismisses an ask by setting a level or
with `DELETE /api/panes/panes/<id>/request-access`.

The workspace limits are real. The token is real. The panes are real. The old
way copied a connection string between the browser and the terminal; this one
hands the agent the environment and gets out of the way.

```text
┌──────────────────────────────────────────────────────────┐
│  DOCUMENT METADATA                                        │
├──────────────────────────────────────────────────────────┤
│  Classification:   Technical / Pane Workspace             │
│  Cat Supervision:  Bowser, monitoring the pane count      │
│  "I Don't Suck":   PASS                                   │
│  Corporate Feelings: HURT (intended)                      │
└──────────────────────────────────────────────────────────┘
```

**DOCUMENT ENDS**

*— Workspace, Floyd's Labs*
*The Garage — Brown County, Indiana*
*"Four panes is a workspace. Five is an incident report."*
