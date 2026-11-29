# Changelog

All notable changes to Townmouse and the TerminalOne engine it embeds.

Townmouse is version 0.3.0 and is licensed AGPL-3.0-only. The 1.0.x entries below are the engine's inherited release history; the version numbers and dates stay exactly where history put them.

## [Unreleased]

### Fixed

- **The top row lists the shells that exist, one chip each.** Two parts of the page each kept a record of sessions in the browser's storage, under two different keys per session, so the row grew two chips per shell, showed only the last five, and kept chips for shells that had ended. A chip labelled with the short session code could not be resumed, and clicking it printed `[resume unavailable — starting fresh shell]` and started another shell. The row is now the server's list, sent to the page whenever it changes and rebuilt on every load. A chip is a named button that switches to its shell and never starts one.
- **A shell is no longer killed five minutes after nobody is looking.** A shell with no viewer was cleaned up while its chip stayed. A shell now keeps running until it is closed, its shell exits, or the app stops.
- **Shells can be closed.** Every shell has a close control on its chip and in the Sessions list, and Tools keeps Close terminal. Each asks first, names the shell and says what the window will show next; confirming ends the shell process. Until now nothing could end a shell short of stopping the app.
- **A shell that cannot be resumed is announced, not replaced.** A page whose shell was gone started a new one with a line of yellow text. It now says what happened, as far as that is known (the app was restarted; the shell was closed), and lands on a shell that exists or on one clear action. A window with no shell no longer reconnects into a new shell on its own.
- The title names the shell being viewed. It was fixed text, so it could disagree with the footer. The footer also keeps the shell and folder after a first load.
- Reloading a page no longer pastes a saved copy of the last screen on top of the resumed shell.
- Opening the Sessions list no longer wraps the + button onto a second line.
- **A shell shows its recent output every time it is rejoined.** The output used to be handed to the first page that rejoined the shell and then dropped, so the second time (switching back from another shell, a reload, a window opened anew) only a prompt was left on screen, which reads as "my session is gone". Each shell now keeps its most recent output (up to 512K characters, whole lines) and every rejoin shows it: once, in order, at whatever width. The store is a list of blocks, so a shell that prints a lot costs almost nothing to keep.
- **A shell takes typing again after it is rejoined.** The page waits for a resumed shell's replay to be fully on screen before it fits the terminal to the window. That word was lost on the way: a feature that watches for clipboard and notification instructions had replaced the terminal's write with one that dropped it. After any rejoin that replayed something, nothing the shell printed next was shown and the terminal stopped following the window's size until the person switched away and back. The published 0.3.0 has this too.
- **A replay is not answered or obeyed a second time.** Old output can ask the terminal where the cursor is. Answered again at a rejoin, the answer was typed into the shell and sat at the prompt as stray characters. Old output can tell the page to set the clipboard or raise a notification; obeyed again at each rejoin, the clipboard was overwritten with something old. The page no longer answers a question from a replay, and an instruction is carried only with output nobody has seen yet.

### Added

- Shells have names (`Shell 1`, `Shell 2`, or a name chosen in the Sessions list), and the Sessions list states how many of the ten sessions are in use.
- Agents can list, start, rename, show and close the shells they start in the terminal row: `panes session list|create|rename|activate|close` and `/api/sessions`, with the pane API's token. The agent guide describes them.
- `tests/session-row.test.cjs` covers the row, closing (the real shell process), a reload, the agent API, the limit, three layouts and an app restart.
- `tests/resume-replay.test.cjs` covers a shell rejoined again and again (switching, a reload, a new window, phone and desktop widths), output printed while nobody watched, typing after a rejoin, the cap on what is replayed, and a replay that asks a question or sets the clipboard.

### Security

- `GET /admin/sessions` and `POST /admin/sessions/:id/kill` are removed. Either could be called by any local process that could reach loopback, without the workspace token. The session list and close now live under `/api/sessions` behind the token; the owner's page uses its own WebSocket.
- **A shell in the terminal row belongs to whoever started it**, as a pane does. The session routes first shipped letting any agent rename any shell, move the person's window onto any shell, and end any shell including one the person started, and they took `createdBy` from the request body. Now the key decides whose shell a new one is (`createdBy` in the body is ignored); on a shell the person started, rename, show and close answer an agent with 403 `OWNER_ONLY` and leave the shell as it was; and an agent's `session list` holds only the shells agents started, with `ownerStarted` counting the rest. An agent's `session list` therefore shows none of the person's shell names or folders. At the cap, an agent holding no shell it may close is told that the person started them all. This is a rule for agents using this API: it does not read or type into any shell, and it does not change the page's own WebSocket, which has never asked for a secret.

### Changed

- Session chips can no longer be dragged to reorder. The drag was announced only by the pointer shape, its order was never kept past a redraw, and neither keyboard nor touch could reach it. The row follows the order the shells were opened in.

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
