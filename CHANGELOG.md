# Changelog

All notable changes to Townmouse and the TerminalOne engine it embeds.

Townmouse is version 0.6.0 and is licensed AGPL-3.0-only. The 1.0.x entries below are the engine's inherited release history; the version numbers and dates stay exactly where history put them.


## [0.6.0] — 2026-12-12

### On-screen keys and a keyboard that no longer covers the terminal

- **The phone keyboard no longer hides the terminal.** The page is pinned to the part of the screen you can see, including when iOS slides it up or down, so the line you are typing on and the keys above the keyboard are always in view. While you type on a short screen, the header, session row, footer and bottom navigation give their room to the terminal; the keyboard key puts the keyboard away and brings them back.
- **One set of on-screen keys for every touch screen** (`public/input-deck.mjs`), shared by the terminal page and the pane workspace, and decided by the screen rather than the browser's name, so Android tablets and phones get them as well as iPhone and iPad. Row one: Esc, Tab, Ctrl, Alt and the arrows; a phone is ten keys across, a tablet takes as many more as fit.
- **Ctrl, Alt and Shift are real modifiers.** One tap holds for the next key, two taps lock. They apply to what you type on the keyboard as well as to the on-screen keys, and they combine (Alt+Left, Shift+Tab, Ctrl+Shift+arrow). A key on a hardware keyboard counts as well: Alt then the keyboard's Left is Alt+Left, Shift then its Tab is Shift+Tab, and that key uses the modifier up instead of leaving it for the next letter. The browser's own Paste is never changed by a held modifier, and neither is dictation: when a phrase is sent again as it grows ("cat", then "cats"), the new end of it is part of the phrase, not a key. Before this, Ctrl applied only to the bar's own buttons.
- **A strip of further keys**, swiped sideways: paste, copy, Home, End, PgUp, PgDn, Ins, Del, twenty Ctrl chords, F1 to F12, and the symbols a phone keyboard buries.
- **Paste and copy.** Paste reads the clipboard, with a text field as the fallback when the browser will not hand it over. Copy takes the selection, or opens the terminal's text full screen for the device's own selection handles, with Copy all.
- **Keys of your own.** Add a label and what it sends (`^C`, `\n`, `\e`, `\t`, `\xNN`, or plain text); they lead the strip.
- **With the keyboard away**, a row of Enter, Space, Backspace, y, n and q answers prompts and drives full-screen programs without raising the keyboard.
- A tap on an on-screen key never takes the keyboard away from the terminal.
- **Paste goes to the terminal you were typing in when you asked, or nowhere.** The clipboard can take a moment to answer, and the paste sheet stays open as long as you like. If an agent shows one of its own shells in that time, nothing is pasted and the page says so. What was on your clipboard is never typed into a shell you did not choose.
- **In the pane workspace the on-screen keys, Paste and Copy act on the pane that has your keyboard.** They used to follow the workspace's active pane, which an agent may move to one of its own panes at any moment; that moves the outline, and no longer moves your keys or your paste. With the keyboard away they stay with the pane you last chose on that device.
- **The Paste in the Tools drawer is a real paste.** It goes through the same path as the on-screen Paste: held modifiers do not change it, it is wrapped as a paste when the shell asks for that, and it is bound to the terminal you were looking at. Text a tool sends for you (a snippet, a line from the history) is never changed by a held modifier either.
- **A long line is copied whole.** The copy view and Copy all used to break a wrapped line at every row; an address or a command now comes back as the one line it was.
- **A swipe that starts on Backspace or an arrow is not a press.** Those keys acted the moment a finger landed, so the swipe up that opens the command history also deleted a character or moved the cursor. They now act when the finger lifts where it landed, or after it has rested there (0.18 s) to start repeating.
- In a narrow desktop window, the pane workspace leaves the keyboard with the keys' own sheets (the key editor, the paste field) when a pane is added or removed elsewhere.

### Removed

- **The seven-second chrome collapse on phones.** A terminal that changes size on a timer redraws the program running in it and moves text out from under a finger. Nothing rearranges itself on a timer now.
- The key-bar settings panel (`keybar-config`) and the two separate iPhone and iPad key bars; the shared keys replace them. The originals are kept in the project's dated quarantine folder, not deleted.

### Known limits

- Ten keys across a phone are 33px wide (31px on a 375px phone), the width of the system keyboard's own keys, and 44px tall.
- Proven in headless Chrome with a simulated keyboard; not yet proven on a physical iPhone, iPad or Android device.

## [0.5.0] — 2026-12-12

### Dedicated browser instance

- Browser panes drive a real Chrome with its own profile directory instead of a throwaway headless build. Engine resolution prefers an installed browser over Puppeteer's downloaded Chrome for Testing; `TOWNMOUSE_CHROME_APP` names a specific application and `TOWNMOUSE_CHROME_PROFILE` sets the profile location.
- The browser is visible by default, so a person can watch the work, sign in when a site asks, and take the mouse for a step that needs one. `TOWNMOUSE_CHROME_HEADLESS=1` restores headless; CI implies it.
- The profile is separate from the operator's own Chrome and never resolves inside it. Cookies and logins survive a restart, so an agent stops re-authenticating — and getting blocked — on every launch.
- An instance left running by an earlier server lifetime is reattached over its DevTools port instead of launching a second browser into a locked profile.
- Agent tabs keep their logins: the agent's cookies are saved to the profile directory when a tab closes and restored into each new agent tab. Human tabs are never saved from that file, so they stay private.
- A second server on the same account takes a profile suffixed with its port instead of attaching to a browser another live server owns, so stopping one server cannot close the other's panes.
- Screenshot polling no longer raises a headed window, so browser panes cannot take focus from the operator.

## [0.4.0] — 2026-11-29

This release carries everything in 0.3.0, which was never published, and what is listed here.

### Fixed

- **A browser pane keeps one size whether it is active or not.** Its editing rows used to be removed from an inactive pane, so the picture shrank on a click and the page inside was laid out again. The rows now keep their place, hidden, and clicking into a pane or away from it changes only which pane is active.
- **A pinch or a zoom key no longer zooms the pane workspace**, wherever the fingers or the keyboard are: over the picture, the title bar, a terminal pane, the bottom bar or inside an open sheet. A plain scroll over the picture still scrolls the page inside, and the menu's Larger text and Smaller text still change the terminal's text size.
- **A new browser pane is ready for its address.** After "Add browser pane" the pane is active and the address box has the focus, and keys typed in the half-second before the pane exists are kept for it. Before, the focus stayed in the terminal and a typed address ran there as a command.
- **The keyboard stays where the person put it.** Typing with the Menu open no longer reaches the terminal, and a change made by an agent no longer throws away a half-typed address.
- On a phone a browser pane keeps its height: at 393 wide the picture is 383×337 again (it had become 383×227).
- A blank pane's address box no longer reads "about:blank", which turned a typed address into an invalid one.
- The block that could appear before a prompt in a narrow terminal pane is gone. It was the mark zsh prints before a prompt, drawn at the shell's width in a pane a column narrower. Earlier output is now shown at the shell's width, and the pane fits to its own afterwards.
- **The top row lists the shells that exist, one chip each.** Two parts of the page each kept a record of sessions in the browser's storage, under two different keys per session, so the row grew two chips per shell, showed only the last five, and kept chips for shells that had ended. A chip labelled with the short session code could not be resumed, and clicking it printed `[resume unavailable — starting fresh shell]` and started another shell. The row is now the server's list, sent to the page whenever it changes and rebuilt on every load. A chip is a named button that switches to its shell and never starts one.
- **A shell is no longer killed five minutes after nobody is looking.** A shell with no viewer was cleaned up while its chip stayed. A shell now keeps running until it is closed, its shell exits, or the app stops.
- **Shells can be closed.** Every shell has a close control on its chip and in the Sessions list, and Tools keeps Close terminal. Each asks first, names the shell and says what the window will show next; confirming ends the shell process. Until now nothing could end a shell short of stopping the app.
- **A shell that cannot be resumed is announced, not replaced.** A page whose shell was gone started a new one with a line of yellow text. It now says what happened, as far as that is known (the app was restarted; the shell was closed), and lands on a shell that exists or on one clear action. A window with no shell no longer reconnects into a new shell on its own.
- The title names the shell being viewed. It was fixed text, so it could disagree with the footer. The footer also keeps the shell and folder after a first load.
- Reloading a page no longer pastes a saved copy of the last screen on top of the resumed shell.
- Opening the Sessions list no longer wraps the + button onto a second line.
- **A shell shows its recent output every time it is rejoined.** The output used to be handed to the first page that rejoined the shell and then dropped, so the second time (switching back from another shell, a reload, a window opened anew) only a prompt was left on screen, which reads as "my session is gone". Each shell now keeps its most recent output (up to 512K characters, whole lines) and every rejoin shows it: once, in order, at whatever width. The store is a list of blocks, so a shell that prints a lot costs almost nothing to keep.
- **A shell takes typing again after it is rejoined.** The page waits for a resumed shell's replay to be fully on screen before it fits the terminal to the window. That word was lost on the way: a feature that watches for clipboard and notification instructions had replaced the terminal's write with one that dropped it. After any rejoin that replayed something, nothing the shell printed next was shown and the terminal stopped following the window's size until the person switched away and back. 0.3.0 has this too.
- **A replay is not answered or obeyed a second time.** Old output can ask the terminal where the cursor is. Answered again at a rejoin, the answer was typed into the shell and sat at the prompt as stray characters. Old output can tell the page to set the clipboard or raise a notification; obeyed again at each rejoin, the clipboard was overwritten with something old. The page no longer answers a question from a replay, and an instruction is carried only with output nobody has seen yet.
- **The terminal's line spacing no longer depends on when its web font arrived.** The grid is measured when the terminal is opened, and the terminal library measures it again only when its font setting changes. If the font was still on its way at that moment, the grid kept the stand-in font's tighter line spacing until the next rejoin: lines 19 px apart and 39 rows, where the font gives 21 px and 35 rows, on about two first loads in five. Each time a font finishes loading, the terminal is now measured again and fitted.

### Added

- **The app says which version it is.** The tab title carries the version on both surfaces, Menu and Settings show it under their title where nothing scrolls, and `/health` reports it. It used to be known only to `townmouse --version`.
- **No change ships without a version.** `npm run version:check` is the one definition of "the version is right": the version agrees in `package.json`, both lockfiles, the changelog and the release notes, each with one release date. Every pull request runs it against the last release tag and refuses a change to what ships unless the version is higher. At release time the same check runs before publishing. `npm run version:bump <version>` writes a new version into every place at once. The rule is written in `docs/PACKAGING.md`, under Versioning.
- **The browser pane is smooth while a person watches it and quiet while they do not.** Chrome sends a picture each time the page repaints, up to 30 a second for one pane and 48 across all panes; before, one picture was taken a second, watched or not. On a Mac with two panes changing: 1.9 pictures a second before, 29 after, and a click reaches the page in about 6 ms instead of about 250. A pane that cannot be seen is not pictured at all. An agent's `observe` still takes its own picture and never waits behind a person's.
- **Agents reach a pane only as far as the owner grants.** A pane belongs to whoever opened it. One the owner opened is Private to agents until the owner chooses View only or Allow control in that pane's header; the server enforces it on every route, not only in the page, so an agent cannot read, type into, move, resize or close a Private pane and sees none of its title, address, folder or output. An agent asks with `panes pane request <pane-id> --level view|control`, and the ask is shown under that pane's header. An agent's own panes, and the Orchestrator pane, are every agent's to use.
- **A password field's value never comes back from a page**, on any route: not in an element catalog, not in the result of a click or of typing, not in the report of the focused field, and a password field cannot be waited on. Typing into the field still works, and the page still receives what was typed.
- Shells have names (`Shell 1`, `Shell 2`, or a name chosen in the Sessions list), and the Sessions list states how many of the ten sessions are in use.
- Agents can list, start, rename, show and close the shells they start in the terminal row: `panes session list|create|rename|activate|close` and `/api/sessions`, with the pane API's token. The agent guide describes them.
- `tests/session-row.test.cjs` covers the row, closing (the real shell process), a reload, the agent API, the limit, three layouts and an app restart.
- `tests/resume-replay.test.cjs` covers a shell rejoined again and again (switching, a reload, a new window, phone and desktop widths), output printed while nobody watched, typing after a rejoin, the cap on what is replayed, and a replay that asks a question or sets the clipboard.
- `tests/pane-stability.test.cjs`, `tests/browser-picture-rate.test.cjs`, `tests/pane-access.test.cjs`, `tests/pane-access-ui.test.cjs`, `tests/password-results.test.cjs`, `tests/owner-key.test.cjs`, `tests/terminal-fit.test.cjs` and `tests/check-version.test.mjs` cover the rest of the above; each fails on the version before.

### Changed

- Session chips can no longer be dragged to reorder. The drag was announced only by the pointer shape, its order was never kept past a redraw, and neither keyboard nor touch could reach it. The row follows the order the shells were opened in.

### Security

- `GET /admin/sessions` and `POST /admin/sessions/:id/kill` are removed. Either could be called by any local process that could reach loopback, without the workspace token. The session list and close now live under `/api/sessions` behind the token; the owner's page uses its own WebSocket.
- **A shell in the terminal row belongs to whoever started it**, as a pane does. The key decides whose shell a new one is (`createdBy` in the body is ignored); on a shell the person started, rename, show and close answer an agent with 403 `OWNER_ONLY` and leave the shell as it was; and an agent's `session list` holds only the shells agents started, with `ownerStarted` counting the rest. An agent's `session list` therefore shows none of the person's shell names or folders. At the cap, an agent holding no shell it may close is told that the person started them all. This is a rule for agents using this API: it does not read or type into any shell, and it does not change the page's own WebSocket, which has never asked for a secret.
- Who is asking is read from the key presented, never from a field in the request. The person's page holds a key of its own that lives for one run of the server; agents hold the workspace token.
- **The owner's key is not had by ordinary requests.** The page is handed its key only when it was opened as a navigation and asks from its own page. A program that merely fetches the page and then asks for the workspace is refused, in words that tell an agent what to do instead (`panes state`, then `panes pane request`). The single-browser workspace's route is guarded the same way.
- **What these rules do not do.** They hold for agents that use the tools Townmouse gives them: the `panes` command, a pane's environment and the pane API. They do not hold against a program on the same Mac that presents itself as the owner's page, by sending a browser's navigation details on purpose, or that drives a real browser. That is what the next stage, agents separated from the owner, is for.

## [0.3.0] — 2026-11-28

### Changed

- **Townmouse has its own service identity on macOS.** The always-on service is installed as `com.floyd.townmouse` on port 11002, its launcher is `townmouse`, and the app bundle's identifier is `com.floyd.townmouse`. Until now the service installer was TerminalOne's with the name swapped: it wrote `com.floyd.terminalone`, took port 11001 and wrote a `t1` launcher, so on a Mac that also had TerminalOne, `t1` and TerminalOne.app opened Townmouse. TerminalOne keeps its label, its port and `t1`.
- **The default port is 11002 everywhere**: the server, the `townmouse` command, the macOS wrapper, `scripts/panes`, `start.sh` and the container (`EXPOSE 11002`). Set `PORT` to use another port when you start the server yourself; the macOS service, its launcher and its icon stay on 11002. Update any bookmark, proxy front or `docker run -p` mapping that named 11001.
- **Upgrading retires the service 0.2.x left behind.** `scripts/install-service.sh` and `scripts/uninstall-service.sh` stop and remove a Townmouse service that 0.2.x installed under TerminalOne's label, and remove the `t1` launcher 0.2.x wrote. The old service is recognised by the package beside its server, whatever its folder is called. A TerminalOne service or launcher is never touched, and neither is a `townmouse` command the installer did not write, such as the one npm creates for the package. If 0.2.x displaced TerminalOne on your Mac, run TerminalOne's own `scripts/install-service.sh` afterwards to restore it.
- `scripts/t1.sh` is now `scripts/townmouse.sh`. The installed `townmouse` launcher accepts `--port <n>`, `--no-open`, `--version` and `--help` like the npm command, starts the service when it is not healthy, and only then opens the workspace.
- The macOS wrapper no longer falls back to a `t1` launcher.

### Fixed

- The service installer test still looked for the engine's pre-rename source file and could not pass, and neither it nor the launcher test ran as part of `npm test`. Both are repaired, extended to prove TerminalOne's service and launcher are left alone, and run in `npm test`, in CI and in a new macOS CI job.
- The smoke and feature tests start their servers on ports of their own instead of product ports, so the test suite cannot collide with an installed service.
- The macOS wrapper is compiled for macOS 13 and newer, as its bundle declares. The compiler had stamped its own default (macOS 28 on one toolchain), so Launch Services refused to open the icon with `kLSIncompatibleSystemVersionErr` while the program ran when started by hand. A macOS CI job now compiles the wrapper with the real compiler and checks that stamp.

### Unchanged

- `TERMINALONE_*` environment variable names.

## [0.2.1] — 2026-11-21

### Security

- Element catalogs never serialize a password field's value. A catalog is served to view-only bearer grants, so returning it would cross the sharing boundary that the image and page text already respect.
- Browser URL waits match literally. A client-supplied regular expression was tested on the event loop, where a catastrophic pattern could stall every terminal, browser, and API request.
- Terminal wait patterns run in a worker thread with a deadline, so a pattern that backtracks pathologically is terminated and refused instead of stalling the server; patterns are capped at 200 characters.

### Packaging

- `repository.url` normalized to `git+https://…`, the form npm requires at publish time.

## [0.2.0] — 2026-11-21

### Standard browser view

- One compact address row is the header. Agent access sits behind **Share** instead of occupying its own row, and the state line is a single slim line.
- A **Collapse** control hides every bar above the page and remembers the choice, leaving a 32 px strip that names the current page and restores the controls. Measured gain: 112 px on desktop, 180 px on tablet, 127 px on phone.
- The mascot lives in the navigation rail only; it no longer occupies the working area.

### Agent control

- Browser panes address controls by role and name across cross-origin frames and open shadow roots. Every observation carries an id, capture time, viewport, scroll offset, address, title, and a truncation flag.
- A coordinate target from a page that has changed since it was observed is refused with "look again"; element refs are stable and re-checked before use.
- Actions report `completed`, `missing`, `wrong-kind`, `failed`, `stale`, or `unconfirmed`, with the focused control and value. Navigation returns the new page's title.
- Modifier chords (`Alt+M`), hover, drag, replace-typing, named-area scrolling, and bounded waits.
- Ordinary commands run as tracked jobs with an exit code; `pane read` defaults to clean screen text and `--raw` keeps the original terminal data.
- Program, agent-reported, and command status are three separate channels, and a fresh program clears the previous agent report.
- Visible maximize/restore control and a fixed-size browser lock that the owner's viewer cannot resize.
- New panes drop inherited parent-harness session markers (`CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, and related).

### Packaging

- Dependency assets resolve through Node's lookup paths, so a normal `npm install` with hoisted dependencies serves the terminal engine instead of 404ing it.
- The server repairs node-pty's macOS spawn-helper mode at startup; npm 12 skips dependency install scripts by default, so the postinstall cannot be the only fix.
- Browser panes fall back to an installed Chrome, Chromium, Edge, or Brave; `GET /health` reports the resolved engine.
- `npx townmouse` works on Node 22–26. Node 22 is still preferred; the engine range is `>=22 <27`.
- Containers accept a remapped host port, the image has a `HEALTHCHECK`, and the build context no longer carries `.runtime`.
- The macOS installer scripts ship in the npm package.
- New gates: `npm run test:package` installs the packed tarball with `--ignore-scripts` and exercises the installed application; `tests/agent-control.test.cjs` covers 36 agent journeys.
- On Linux the package gate installs with the native build, because node-pty has no Linux prebuild. The server now explains a missing terminal engine and names the remedy (`npm rebuild node-pty`, `npm install --allow-scripts=node-pty townmouse`, or the container) instead of dying in a require stack.

## [0.1.0] — 2026-11-15

### Workspace

- Four-pane workspace tabs: any mix of PTY terminals and real Chromium browsers, up to four panes per tab and 24 tabs.
- Terminal agents receive `TOWNMOUSE_API`, `TOWNMOUSE_TOKEN`, `TOWNMOUSE_TAB_ID`, `TOWNMOUSE_PANE_ID`, and `TOWNMOUSE_PANES_CLI` in every pane; `scripts/panes` controls tabs, panes, URLs, input, reads, named keys, bracketed send-text, waits, agent state, dialogs, attachments, and pane order.
- Pane terminals start at the client's measured dimensions, expose `lastOutputAt`/`idleMs`/exit status, and accept agent-reported working/blocked/idle/done state.
- Workspace state, tab titles, pane cwd, browser URLs, and active selection survive a server restart.
- Visible tab strip, draggable terminal/browser separators, 7-second idle chrome collapse, and phone/tablet/desktop layouts.
- Draggable pane dividers with per-tab ratios, keyboard resizing, double-click reset, pane headers that drag to reorder, and a maximize chord.
- Phone key bar for panes (Esc, Tab, sticky Ctrl/Alt, Ctrl+C, arrows, Home/End, PgUp/PgDn), a word-wrapped Reader transcript, terminal context menus, and a shortcut sheet.
- Restart epochs and a restored-layout notice; answerable page dialogs; browser Forward; software-keyboard inset handling.

### Attachments

- Attach button in the main bottom navigation and pane menu, backed by a multi-file picker.
- Image and file paste uploads once and inserts a shell-quoted path; terminal agents and humans see the stored path.
- Drops outside a terminal never type file bytes or `data:` URIs into a PTY.

### Fixed

- Resuming at a different width replays a control-free transcript built from the width each output was produced at, so shell redraws cannot fragment commands.
- Blank browser panes survive restart instead of being discarded; restarts mint an epoch and tell the client what was not restored.
- Queued terminal input survives a workspace tab switch and reuses one queue per pane.
- A page popup can no longer crash the server; a superseded window can no longer detach a live resumed shell; dead Chromium pages are pruned.
- Slow terminal readers are disconnected into the polling fallback instead of growing server memory without bound; at most four SSE streams are open.
- The attachment picker inserts its path and shows a copyable URL card; active HTML/SVG downloads instead of rendering.
- Bare Ctrl+C always interrupts, even with a selection.

### Security

- Owner bootstrap and attachment uploads require an HttpOnly SameSite owner capability minted on page navigation. Header-less local callers and pane-token callers receive 403.
- Attachments are served with a sandbox CSP and `Cross-Origin-Resource-Policy: same-origin`.
- Chromium keeps its renderer sandbox by default; containers/CI opt out explicitly with `TOWNMOUSE_CHROMIUM_NO_SANDBOX=1`. Session and pane APIs bind loopback only unless Docker sets `HOST=0.0.0.0` for port forwarding.
- Attachment uploads are owner- or pane-token gated, daily-quota bounded, archived by age, and served with a sandbox CSP plus download disposition for active document types.

### Packaging and tests

- npm CLI (`bin/townmouse`), Dockerfile, npm files allowlist, and AGPL-3.0-only licensing.
- New regression coverage for pane API limits, persistence, resume width, attachment picker/paste/drop, and popup safety.

## [1.0.3] — 2026-11-08

- The engine learned to take dictation. Voice / speech-to-text has a settings section; the STT command, model, language, and argument template are saved server-side in `~/.config/terminalone/voice.json` and used at transcription time.
- Audio is staged under `~/.cache/terminalone`. The server accepts `.txt` or `.srt` output and no longer assumes `whisper` is on `PATH` or that a fixed `tiny.en` model is the only game in town.
- Explicit `TERMINALONE_STT_*` environment values override the saved setting for deployment and tests.

## [1.0.2] — 2026-11-06

- Added a one-tap **Ctrl+b** shortcut for herdr to the iPhone/iPad key bar and the Snippets row. It sends Control plus lowercase b immediately, without switching keyboards or pressing Enter.
- Shell respawn storms are bounded, early input survives, and terminal context resets more cleanly after disconnects.
- If `/bin/zsh` is missing on the host, the engine falls back to an available shell.
- Hardened the browser input-guard so short batched keystrokes are not dropped.
- Patched body-parser, proxy-addr, and qs advisories, and pinned CI to Node 22.
- Moved the package homepage to https://floydslabs.com and refreshed the commercial studio screenshots.

## [1.0.0] — 2026-06-26

### Initial public release

This is the first public release of TerminalOne, the browser-based terminal engine Townmouse embeds: 39 feature modules and PWA install support.

### Features

- Live PTY terminal via WebSocket — your actual shell, in your browser
- 39 feature modules covering command palette, session switching, search, clipboard, export, zoom, theme catalog, autosave, OS notification bridge, configurable key bar, and more
- Voice input module with bounded browser microphone capture, local Whisper-backed server transcription, review-before-run insertion, and oversized audio guards
- PWA support — install on iPad/iPhone as a standalone fullscreen app
- macOS launchd service installer with `t1` CLI launcher and Spotlight integration
- Responsive layout across phone, tablet, and desktop
- Settings import/export and theme system with dark/light mode
- 20/20 ShellFish-parity features implemented and tested

### Build and test

- 6 test suites (input-guard, smoke, feature, feature-behavior, voice, responsive)
- Install/uninstall/reinstall verified end-to-end
- Beta release review cleared with no blockers
