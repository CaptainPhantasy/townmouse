# Townmouse

## Or: The terminal is the house. The browser is the town. The mouse runs both.

<img src="public/brand/townmouse-monocled.webp" alt="Townmouse, the monocled colonial mouse holding a terminal sign" width="260">

**DOCUMENT CLASSIFICATION:** PRODUCT README / CAFFEINATED / ANTI-CORPORATE  
**DATE RECORDED:** 2026-11-15 — 2:47 AM, because that is when the real work happens  
**LOCATION:** The garage, Brown County, Indiana  
**BEVERAGE:** Coffee that tastes like motor oil (fresh pot)  
**CAT SUPERVISION:** Bella on quality assurance; Bowser monitoring the routers  
**CURRENT STATE:** Terminal open, browser open, no subscription in sight

Townmouse is a terminal and agent browser workspace that runs on your own
machine. A live PTY shell and live Chromium pages share one workspace. You can
work in both. So can an agent. No hosted dashboard, no per-seat invoice, no
"contact sales" button lurking behind the terminal.

This is local software: a Node server and a static front end. The server listens
on `127.0.0.1` at port 11002 by default, and anything the terminal runs has your
account's authority. That is the deal. Treat it like a loaded shell, because it
is one. Port 11001 belongs to TerminalOne, the terminal engine Townmouse embeds,
so the two products run side by side on one machine.

## What it does (Or: Fewer tabs, more work)

- **Terminal.** A real PTY with your shell, on-screen keys for touch screens, themes, and the
  existing terminal feature modules. Every shell you open is a session with a
  chip in the top row: click a chip to go back to that shell, close it from its
  chip or from the Sessions list, and give it a name in the list. A shell keeps
  running while you look at another one, until you close it or the app stops;
  at most ten run at once. The footer shows the shell, working directory, and
  uptime. The terminal does not pretend to be a text box.
- **Pane workspace.** The native path for agent work. Open `/panes.html` for a
  2x2 grid of up to four live panes per tab, each one a terminal or a browser
  page. The orchestrator agent creates and drives them through the injected
  `TOWNMOUSE_API` and `scripts/panes` interface. No connection code is copied
  between the browser and the terminal. Browser viewports reflow to the pane,
  and dropped or pasted files upload once and arrive in the terminal as a real
  path.
- **Browser.** Real browser pages on the terminal host, each in its own context
  with its own cookies, not an iframe wearing a trench coat. The browser is a
  real Chrome by default, running against its own profile directory, so the
  Chrome you already use is never opened or reused. The pane workspace is the
  native way to use them; the single-browser workspace remains for
  compatibility. Agent tabs keep their logins between runs; human tabs stay
  private.
- **Agent browser.** A separate context with control granted. Hiding the view
  keeps it running in the background; reopen Agent to observe the same context.
  In the pane workspace, the agent works through the injected environment, on its
  own panes and on the owner's panes the owner has granted. The single-browser
  view keeps its bearer-token path for compatibility.
- **Three layouts.** Desktop sidebar, tablet rail, phone bottom navigation. The
  phone shows one task surface at a time. On a touch screen the terminal has
  its own keys: Esc, Tab, arrows, real Ctrl, Alt and Shift that also apply to
  what you type, twenty Ctrl chords, F1 to F12, paste, copy, and keys you
  define. With the keyboard up, the terminal and its keys fill the part of the
  screen you can see. Nothing rearranges itself on a timer.
- **Installable.** Add it to the home screen on iPad or iPhone. The shell and
  workspace load from the local server. Offline coverage is the shell only; live
  PTYs and browser pages still need the server.

### The three layouts (Or: One product, three rooms)

![Desktop layout](docs/screenshots/desktop-1440x900.png)
![Tablet layout](docs/screenshots/tablet-820x1180.png)
![Phone layout](docs/screenshots/phone-393x852.png)

Desktop keeps a persistent sidebar and runs terminal and browser side by side;
tablet replaces it with a labeled rail and stacks the surfaces over the
on-screen keys; phone uses bottom navigation for one surface at a time, with
ten keys across above it.

## Requirements (Or: The parts you actually need)

Node.js 22.x (preferred; 22–26 are accepted) and npm on macOS or Linux. Puppeteer
is a production dependency because browser tabs and panes are real pages.
TownMouse uses an installed Chrome, Chromium, Edge, or Brave when one exists, and
falls back to Puppeteer's downloaded build only when none does: that download is
Chrome for Testing, which carries its own fingerprint and no profile history.
`TERMINALONE_CHROME` names a specific binary; `TOWNMOUSE_CHROME_APP` names an
application such as Chrome Beta. `GET /health` reports which engine resolved.

The browser keeps its own profile directory, so it stays signed in between runs
and never touches the Chrome profile you use yourself. On macOS that is
`~/Library/Application Support/Townmouse/browser-profile`, on Linux
`~/.local/share/townmouse/browser-profile`; `TOWNMOUSE_CHROME_PROFILE` moves it.
It opens in a window by default, so you can watch, sign in, or take over.
`TOWNMOUSE_CHROME_HEADLESS=1` runs it without a window, and TownMouse chooses
that itself in CI and on any host with no display.
The pages need a
browser that marks its own requests: Chrome 76 or later, Safari 16.4 or later,
or Firefox 90 or later.

On Linux, npm 12 skips dependency install scripts by default and node-pty has no
prebuilt Linux binary; install with `--allow-scripts=node-pty`, or run
`npm rebuild node-pty`, then `npm run doctor`. The container needs neither.

`npm run doctor` checks the Node version and native modules. If `node-pty`
needs rebuilding, `npm run repair` does that. The engine is native code; it is
not going to apologize for needing a compiler.

## Run it (Or: Four doors, one room)

### From source (Or: The workbench)

```sh
git clone https://github.com/CaptainPhantasy/townmouse.git
cd townmouse
npm ci
npm start
```

Open `http://localhost:11002`. The server binds to `127.0.0.1`. A terminal can
run commands with your account's permissions; keep the server on loopback
unless you have an authenticated proxy in front.

### From npm (Or: The package is the product)

```sh
npm install -g townmouse
townmouse --version
townmouse                       # starts the server and opens the workspace
townmouse --port 12000 --no-open
```

`npx townmouse` runs it without a global install. The command starts the server,
prints the URL, and opens a browser unless `--no-open` is passed; `--help` and
`--version` do what they say.

A running copy says which version it is by itself: on the line under the Menu
title in the pane workspace, on the line under the Settings title in the
terminal workspace, and in the window title. `GET /health` returns it as
`version`.

The first run creates `~/.townmouse` (mode 0700) holding the workspace token
(mode 0600) and the attachment tree. Back that directory up before upgrades; it
is the part that is yours.

```sh
npm run doctor     # Node version and native modules
npm run repair     # rebuild node-pty if the engine and the runtime disagree
```

On Linux with npm 12, dependency install scripts are skipped by default and
node-pty has no Linux prebuild. Allow the build, or rebuild afterwards, then
check:

```sh
npm install -g --allow-scripts=node-pty townmouse
# or, in an existing install:
npm rebuild node-pty
npm run doctor
```

If the terminal engine cannot load, the server says so and names those remedies
instead of printing a stack trace.

On macOS, the installed package can also run as an always-on service with its own
`townmouse` launcher:

```sh
"$(npm root -g)/townmouse/scripts/install-service.sh"
townmouse                       # starts the service if needed, then opens the workspace
"$(npm root -g)/townmouse/scripts/uninstall-service.sh"
```

The service is `com.floyd.townmouse` on port 11002. TerminalOne keeps its own
service, port 11001 and `t1`; installing Townmouse never takes them over.

Upgrade, roll back, uninstall:

```sh
npm install -g townmouse@latest     # upgrade
npm install -g townmouse@0.2.1      # roll back to a known version
npm rm -g townmouse                 # uninstall
```

Data is compatible within a minor version. A breaking data change would get a
migration note, not a shrug.

### From the release tarball (Or: When the registry is not the route)

Every release attaches the exact tarball and its checksum, byte for byte the
same artifact the registry serves:

```sh
VERSION=0.2.1   # set to the release you want
curl -LO "https://github.com/CaptainPhantasy/townmouse/releases/download/v$VERSION/townmouse-$VERSION.tgz"
curl -LO "https://github.com/CaptainPhantasy/townmouse/releases/download/v$VERSION/SHA256SUMS"
shasum -a 256 -c SHA256SUMS
npm install -g "./townmouse-$VERSION.tgz"
```

### With Docker (Or: The room in a box)

```sh
TOWNMOUSE_VERSION=$(node -p "require('./package.json').version") \
  GIT_REVISION=$(git rev-parse HEAD) \
  docker build \
    --build-arg TOWNMOUSE_VERSION="$TOWNMOUSE_VERSION" \
    --build-arg GIT_REVISION="$GIT_REVISION" \
    -t townmouse:"$TOWNMOUSE_VERSION" \
    -t townmouse:latest .
docker run --rm -p 127.0.0.1:11002:11002 \
  -v townmouse-home:/home/node/.townmouse \
  -v townmouse-config:/home/node/.config/terminalone \
  townmouse:latest
```

The image carries Open Container labels for its version and the exact commit it
was built from, so an image can be traced back to the source. It is built
locally today; a registry tag will be added when the registry is chosen.

The image uses `node:22-alpine` and installs Chromium. The volume holds
the workspace data. Mount project directories explicitly; the terminal starts
in `/home/node`. `GET /health` returns `status: "ok"`.

Inside the container the server listens on `0.0.0.0` so Docker can forward the
port; the `-p 127.0.0.1:...` above is what keeps it off your network. Do not
publish it on `0.0.0.0` without an authenticated HTTPS proxy. Chromium runs
without its sandbox in this image because the container has no user namespace
setup for it; treat the image as a trusted single-user boundary.

## Use it from a phone or tablet (Or: The tailnet is the front door)

The app installs from the browser on iPad or iPhone. The workspace and terminal
shell come from the local server; live PTYs and browser pages need it running.

Do not expose the raw loopback server. Put an HTTPS proxy or tunnel in front
that requires you to sign in before it forwards **any** request, including
WebSocket connections. Start Townmouse with the exact public address:

```sh
TERMINALONE_TRUSTED_ORIGINS=https://townmouse.example.com npm start
# or, from an installed package:
TERMINALONE_TRUSTED_ORIGINS=https://townmouse.example.com townmouse --no-open
```

The proxy must forward to `http://127.0.0.1:11002`, preserve the public `Host`
header and browser `Origin`, and support WebSocket upgrades. The setting takes
exact HTTPS origins separated by commas; wildcards, paths, embedded credentials,
and plain HTTP remote addresses are rejected. It allows an address. It does not
add authentication. Keep the server on loopback and let the proxy do the
sign-in.

On a tailnet, publish with `tailscale serve` on a claimed port bound to
loopback. Never expose it with Funnel without explicit approval. The mesh is the
gate; the server is not the gate.

## The pane workspace (Or: Four panes, one token, zero codes to copy)

The pane workspace is the native path for agent work. Open `/panes.html`,
`/panes`, or **Panes** in the workspace sidebar.

A workspace tab holds up to four panes in a 2x2 grid. Each pane is a live PTY
terminal or a live browser page. Tabs are created by the human or by
the orchestrator, and every tab can hold a different mix. The server caps the
workspace at 24 tabs and four panes per tab, with 24 terminal panes. The browser
runtime caps open browser contexts at 32. That gives a runaway agent a ceiling
before it gives the machine a funeral.

### For a person (Or: The controls you actually touch)

**Tabs** in the bottom bar lists, switches, creates, and closes workspace tabs.
**Menu** adds a terminal or browser pane, opens Reader, adjusts terminal text,
or shows the shortcut sheet. **Keyboard** focuses the active terminal; in a
browser pane it focuses the page-type field. `Alt+T` creates a tab, `Alt+1..9`
selects one, `Alt+Arrow` moves pane focus, `Alt+Shift+Arrow` reorders a pane,
`Alt+M` maximizes (the pane header also carries a visible maximize/restore control), and `Alt+W` asks before closing the active pane. Drag a pane
header to reorder it, or drag the divider between panes to resize them.

Browser panes accept clicks, wheel scrolling, touch-drag scrolling, typing,
Back, Forward, Reload, and an address. The browser is a real browser page
rendered by the server, and its viewport reflows to the pane's actual size so
text wraps at the pane edge. `alert`/`confirm`/`prompt` dialogs wait for an
answer in a pane card (or `panes pane dialog`) instead of deadlocking the page.

**Your panes are yours.** Each pane you open says in its header what an agent
may do in it, under **Agent access**: **Private**, **View only**, or **Allow
control**. These are the same three levels, in the same words, as the browser
tab's Share row. Yours start Private, and no agent can see into one, read from
it or type into it until you say so. When an agent needs one of your panes, it
asks; the ask appears on that pane, with its reason, and you answer there: View
only, Allow control, or Not now. Setting a pane back to Private ends what an
agent was doing on it at once. The Orchestrator pane, and any pane an agent
opens, belong to the agents, and are marked that way.

Drop or paste a file or image onto a terminal pane. The file is uploaded once
into the state directory's `attachments/<date>/` tree (25 MB per request; daily
quota; old buckets archived), and a shell-quoted absolute path is inserted into
the PTY; the terminal never receives a base64 stream. The attachment card shows
the path and URL, and the browser pane can open the loopback URL. This is the
drag-and-drop people have expected since roughly 1995.

### For an agent (Or: The environment is the handshake)

Each terminal pane is spawned with:

```text
TOWNMOUSE_API=http://127.0.0.1:<port>/api/panes
TOWNMOUSE_TOKEN=<workspace token>
TOWNMOUSE_TAB_ID=<this tab>
TOWNMOUSE_PANE_ID=<this pane>
TOWNMOUSE_PANES_CLI=<repo>/scripts/panes
```

No code is copied between the browser and the terminal. Run the CLI directly:

```bash
"$TOWNMOUSE_PANES_CLI" guide
"$TOWNMOUSE_PANES_CLI" state
"$TOWNMOUSE_PANES_CLI" tab create --title "Second workspace"
"$TOWNMOUSE_PANES_CLI" pane create --kind terminal
"$TOWNMOUSE_PANES_CLI" pane create --kind browser --url https://example.com
"$TOWNMOUSE_PANES_CLI" pane exec <pane-id> -- "npm test"       # tracked job, exit code
"$TOWNMOUSE_PANES_CLI" pane run <pane-id> "npm test"           # typed line, unconfirmed
"$TOWNMOUSE_PANES_CLI" pane wait <pane-id> --match "PASS" --timeout 60000
"$TOWNMOUSE_PANES_CLI" pane read <pane-id> --lines 120         # clean screen text
"$TOWNMOUSE_PANES_CLI" pane read <pane-id> --raw
"$TOWNMOUSE_PANES_CLI" pane browser observe --elements
"$TOWNMOUSE_PANES_CLI" pane browser click --ref e12
"$TOWNMOUSE_PANES_CLI" pane browser type --ref e12 --replace "café 東京"
"$TOWNMOUSE_PANES_CLI" pane browser key Alt+M
"$TOWNMOUSE_PANES_CLI" pane browser scroll --ref e12 --dy 400
"$TOWNMOUSE_PANES_CLI" pane browser wait --text "Saved" --timeout 10000
"$TOWNMOUSE_PANES_CLI" pane browser sizing fixed --width 1280 --height 800
"$TOWNMOUSE_PANES_CLI" pane status <pane-id> --state blocked
"$TOWNMOUSE_PANES_CLI" pane text <pane-id>
"$TOWNMOUSE_PANES_CLI" pane request <pane-id> --level control --message "why"
"$TOWNMOUSE_PANES_CLI" attach ./screenshot.png --pane <pane-id>
```

`panes guide` prints the instruction sheet an agent gets on connect: every tool,
what it needs, what it returns, and what this connection may not do. `pane
create` defaults to the current tab; a tab holds up to four panes and can mix
terminals and browsers freely.

A pane you open through the CLI or the API is yours to use, and so is the
Orchestrator pane. A pane the owner opened is Private to you until they give it
View only (you can read it) or Allow control (you can read and drive it).
`panes state` says what you have on every pane, under `agentAccess`; a Private
pane of the owner's appears there as an empty shape. A refusal names the pane's
level and the command to ask for more:

```sh
"$TOWNMOUSE_PANES_CLI" pane request <pane-id> --level view|control --message "what you need it for"
```

The ask is shown on that pane, and the command waits for the answer (up to two
minutes; `--timeout` changes it, `--no-wait` returns at once, `--cancel`
withdraws it). It exits 0 when the owner gives access, 3 while the answer is
still waiting, and 5 when the owner says Not now. A pane the owner just said Not
now to cannot be asked about for five minutes. To show the owner one of your own
panes, report it with `pane status` and bring it forward with `panes active`.

`pane exec` runs one non-interactive command as a tracked job and returns its id,
status, exit code, and output; `pane job` reads it again. `pane run` types into
the interactive terminal and does not prove the command finished. `pane read`
returns clean screen text; `--raw` keeps the original escape data. `pane wait`
blocks on text, a regex, an idle interval, or an agent-reported state, always
with a timeout. Regex patterns run in a worker thread with a deadline, so a
pathological pattern is refused instead of stalling the server.

Browser panes are driven by ref from `pane browser observe --elements`: role,
name, value, state, and box, across cross-origin frames and open shadow roots.
Coordinate clicks still work. Every action reports completed, missing,
wrong-kind, failed, stale, or unconfirmed, and a target from a changed page is
refused with "look again". `pane text` reads the page's visible text and says
when it was cut short. The owner's view of a browser pane is refreshed quickly
only while someone can see it (up to 30 pictures a second while the page is
changing) and not at all while they cannot; an agent's `observe` is its own
capture and does not depend on that.

Status is three separate facts, not one badge: the program is running or exited;
the agent last reported a state (with the age of that report); and the last
tracked command has its own result. `attach` uploads with the scoped pane token
and prints the path and URL.

The workspace survives a server restart: tab titles, pane kinds, terminal
working directories, browser URLs, pane order, and the active tab are saved in
`~/.townmouse/workspace.json`. The PTYs start fresh, because a shell process
does not survive its server. The layout does; the client sees a new epoch and
is told that scrollback and running jobs were not restored.

## Shell sessions (Or: every shell is accounted for)

Every shell on the terminal screen is a session, and the top row lists them:
one chip per live shell, in the order you opened them. A chip names its shell
(`Shell 1`, `Shell 2`, or a name you give it), the current one is marked, and
the title reads `Townmouse / <name>`. Clicking a chip, or pressing Enter on it
from the keyboard, always takes you to that shell. It never starts another.
Left and Right move between chips. On a phone the chips give way to the
Sessions list, which the session pill opens.

A shell keeps running while you look at another one, and after you close the
browser or the computer sleeps, until you close it or the app stops. At most
ten run at once. The Sessions list says how many are in use, and starting an
eleventh is refused with that reason.

### For a person (Or: three things to do with a shell)

- **Switch.** Click a chip, or open the session pill (it names the current
  shell) and choose from the list.
- **Name.** In the Sessions list, press the pencil beside a shell. Enter
  saves; Escape keeps the old name. Names are unique.
- **Close.** Press the × on a chip, or Close in the list, or Close terminal in
  Tools. Every close asks first and names the shell. Confirming ends that
  shell and anything still running in it. If you closed the shell you were in,
  the window moves to the next one. If it was the only one, the terminal area
  says so and offers Start a shell. A shell is never started on your behalf.

A reload brings back the same row and the same current shell. Come back to a
shell by any route, a switch, a reload or a window opened anew, and it shows
its recent output, once, and takes your typing at once. An app restart
ends every shell, because each shell is a process of the app. Afterwards the
window shows one new shell and says that the earlier ones ended. Nothing from
before is listed as if it were still running.

### For an agent (Or: the same list, the same actions)

The shells agents start in the terminal row answer under `/api/sessions` with
the same workspace token as the pane API, and in the command-line tool as
`panes session`. A shell belongs to whoever started it: these commands reach
the shells agents started, `session list` shows those and only counts yours,
and an agent cannot rename, show or close a shell you started.

```bash
"$TOWNMOUSE_PANES_CLI" session list
"$TOWNMOUSE_PANES_CLI" session create --name build --cwd ~/code/app
"$TOWNMOUSE_PANES_CLI" session rename build --name tests
"$TOWNMOUSE_PANES_CLI" session activate tests    # only when the owner asked to see it
"$TOWNMOUSE_PANES_CLI" session close tests
```

A session is named by its name, its id, or the first eight or more characters
of its id, among the shells in `session list`. Creating and renaming leave the
shell the owner is looking at alone, and the owner sees each change in the row
at once. `activate` is the one action that moves the owner's view: every open
Townmouse terminal window shows that shell. Close the shells you start. They
do not go away on their own.

## The single-browser workspace (Or: The compatibility wing)

The pane workspace is the native path. The original single-browser workspace
remains for compatibility: the terminal surface, a tab strip of browser tabs,
and a separate agent browser.

Open **Browser** or a new tab. Enter a web address, search phrase, or localhost
URL. Navigation, clicks, typing, and scrolling happen in the real page on the
terminal host, not in an iframe.

Human tabs start Private. **Share** opens the permission row at every width -
View only, Allow control, Copy connection, Read page, Close tab - and it starts
closed so the page keeps the space. Changing the permission rotates the token;
choosing Private rejects subsequent token requests; closing a tab destroys its
context. A **Collapse** control removes every bar above the page and remembers
the choice, leaving a slim strip that names the page and brings the controls
back. The mascot stays in the navigation rail. On a phone, the tab strip,
address bar, and type row sit at the bottom above the remote keyboard; the
address bar carries back, forward, reload, and Go.

The agent browser is a separate context with control granted. Hiding the view
keeps it running in the background; reopen Agent to observe the same context. Its bearer-token API
is documented in [docs/browser-workspace.md](docs/browser-workspace.md). For
agent work in the pane workspace, use the injected environment and
`scripts/panes` instead; there is no connection code to copy.

## Security and limits (Or: Bad news first, then the receipts)

- The terminal runs with your account's permissions. Keep the server on loopback
  unless an authenticated proxy is in front.
- Browser tabs and panes are isolated contexts with their own cookies, stored in
  Townmouse's own profile directory — not your personal Safari or Chrome profile,
  which is never opened. That directory holds live session cookies, so treat it
  as a secret. Contexts are not a security boundary against a process that
  already has unrestricted access to the host.
- Grants protect cooperative API clients. They do not protect against a hostile
  process with host access.
- On the pane workspace, a pane the person opens is Private to agents until they
  grant View only or Allow control from that pane's header. The server enforces
  it on every route, not only in the page: an agent cannot read, type into,
  move, resize or close a Private pane, and sees none of its title, address,
  folder or output. What an agent has on a pane is stated in every state
  response (`agentAccess`). An agent's own panes, and the Orchestrator pane, are
  every agent's to use.
- On the terminal screen, a shell you open is yours: an agent cannot rename it,
  bring your window to it, or close it, and its name and folder are not shown
  to agents, only counted. The server enforces this on every route, not only in
  the page. A shell an agent opens is any agent's to rename, show and close.
- The server tells the owner's page from an agent by the key each presents,
  never by a field in the request. The page is handed its own key once, by a
  route that answers only a page reached by a navigation in a browser and only
  to that page's own request; agents hold the workspace token. Neither is asked
  for the other.
- **What the per-pane setting holds against, and what it does not.** It holds
  against an agent's own key (the `panes` command, a pane's environment). It
  does not hold against a program on the same Mac that presents itself as the
  owner's page: one making ordinary requests is refused, but one that sends a
  browser's navigation details on purpose, or drives a real browser, is not told
  apart from the page. That is what the next stage, agents separated from the
  owner, is for.
- Browser sessions and grants live in memory. Restarting the server closes them;
  saved browser profiles and seamless session persistence are not implemented.
  The pane layout survives a restart; the grants on your panes do not, so your
  panes come back Private and an agent asks again.
- Shell sessions are processes of the app. Each keeps running, with or without
  a viewer, until it is closed; all of them end when the app stops.
- Browser audio, native file-picker and download dialogs, extensions, and
  password-manager integration are not provided. Dropped files use the
  attachment path above.
- The browser viewer is image-based: it is remote interaction, not a native DOM
  exposed to the viewer's assistive technology.
- A password field's value never comes back from a page, on any route: not in an
  element catalog, not in the result of a click or of typing, not in the report
  of the focused field, and a password field cannot be waited on. An agent can
  focus and type into one without reading it, and the page still receives what
  was typed.

### Your data (Or: The files that stay yours)

Workspace data lives in `~/.townmouse`:

- `pane-token` — the workspace API token, mode 600.
- `attachments/<date>/` — dropped files, mode 700/600.
- `workspace.json` — tabs, panes, URLs, and the active tab, mode 600.
- `~/.config/terminalone/voice.json` — voice command, model, language, and
  arguments, mode 600. Outside `~/.townmouse`, so a Docker run mounts it as the
  second volume.

Back up `~/.townmouse` before upgrades. Project files live wherever you mounted
them, never inside the package directory. Docker uses the `townmouse-home`
volume for the same data.

## Development (Or: Tests before vibes)

The project keeps its own test suite and its release gates use it; the suite is
not part of the installed package. `npm start` runs the workspace from source,
and `npm run doctor` checks the native engine.

Design notes live in [DESIGN.md](DESIGN.md). The product follows the Legacy
Design Studio's Frontend Design workflow, with the Open Design anti-AI-slop
review as its supplemental checklist.

More docs:

- [docs/panes.md](docs/panes.md) — pane workspace and agent CLI.
- [docs/browser-workspace.md](docs/browser-workspace.md) — browser tabs and the legacy bearer-token API.
- [docs/PACKAGING.md](docs/PACKAGING.md) — npm, Docker, the macOS wrapper, release gates, and backup.
- [TOWNMOUSE.md](TOWNMOUSE.md) — product boundary and origin.

## Status (Or: Version 0.2.1, and honest about it)

Version 0.2.1. 0.1.0 was the first product cut. Available from npm as
`townmouse@0.2.1`, as a checksummed tarball on the GitHub release, and as a
locally built container image. Two working surfaces: the single terminal/browser
workspace and the pane workspace. The pane workspace is the
native path for agent work; the single-browser workspace remains for
compatibility. Known limits are under Security and in
[docs/PACKAGING.md](docs/PACKAGING.md).

## Terminal engine (Or: The engine stays in the engine bay)

The terminal is TerminalOne, the canonical standalone PTY from Floyd’s Labs,
embedded in Townmouse. The terminal surface — PTY, session resume, key bar,
themes, and feature modules — comes from the engine. Townmouse owns the browser
workspace, agent browser, view/control grants, the pane system, and the
interface. Browser-workspace features do not go upstream into TerminalOne. See
[TOWNMOUSE.md](TOWNMOUSE.md) for the product boundary and origin.

## Credits (Or: The cats get a logo, not the product)

Built at [Floyd’s Labs](https://floydslabs.com). The creator credit in the app
uses the Floyd’s Labs neon-cats mark. Bella and Bowser did not review this README,
but Bella walked across the keyboard at least once, which counts as QA.

## License (Or: The give-back rule)

AGPL-3.0-only. If you run Townmouse, or a modified version of it, as a network
service, you must offer the complete corresponding source to the people who use
it. Distributing it also requires the source. TerminalOne's license and
copyright notices remain with the portions it supplies.

### Why AGPL-3.0-only (Or: Because the subscription treadmill can keep walking)

At Floyd’s Labs we build local tools that should stay useful to the people who
run them. We release Townmouse under the GNU Affero General Public License v3,
and only v3, for three plain reasons:

- **Open Exchange.** The work should be available to independent developers,
  self-hosters, and hobbyists for personal and local use.
- **The Give-Back Rule.** If you modify Townmouse and expose it as a network
  service, the AGPL requires you to offer your modified source under the same
  terms.
- **Passive Protection.** The license keeps self-funded lab work a shared asset.
  A proprietary service cannot build on Townmouse without making its modified
  source available under the same terms.

That is the point. Nobody gets to take the garage work, put a Patagonia vest on
it, and charge rent for the terminal.

---

┌──────────────────────────────────────────────────────────┐
│  DOCUMENT METADATA                                        │
├──────────────────────────────────────────────────────────┤
│  Classification:   Product README / Floyd's Labs           │
│  Cat Supervision:  Bella approved; Bowser monitoring       │
│  "I Don't Suck":   PASS                                    │
│  Corporate Feelings: HURT (intended)                       │
└──────────────────────────────────────────────────────────┘

**DOCUMENT ENDS**

*— The Garage, Product Documentation Division*  
*Floyd’s Labs — Brown County, Indiana*  
*“The terminal is the house. The browser is the town. The mouse is the product.”*
