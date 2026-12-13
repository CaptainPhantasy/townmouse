# Townmouse — Single Source of Truth

**Project:** Townmouse
**Document:** `docs/townmouse_SSOT.md` (canonical project SSOT)
**Created:** 2026-11-15T15:44-05:00 (project-entry procedure, MegaFloyd.md §§4–6)
**Last updated:** 2026-12-12T01:20-05:00
**Policy:** `MegaFloyd.md` (project root) — see §Policy provenance

This document records **project facts, owner requirements, locations, decisions and evidence**. It is not a behavioral policy and does not create agent rules. Where an earlier document disagrees with a fact here, this SSOT is the maintained record — but a live check of source or runtime outranks both.

---

## 1. Identity

| Field | Value | Evidence |
|---|---|---|
| Project name | Townmouse | `package.json` `"name": "townmouse"`; `TOWNMOUSE.md` "Display name: **Townmouse**" |
| Version | 0.1.0 | `package.json` `"version"` |
| Owner | Douglas (Floyd's Labs) | `docs/reference/TerminalOne_Engine_SSOT.md` Key Decisions "Decided By: Douglas"; `.quarantine/2026-11-15/README.md` "Douglas review queue" (reported in docs, not independently verified) |
| Purpose | A terminal and agent browser workspace: a real shell and real browser pages on the same host, in one workspace. Terminal is the anchor; browser is a peer surface. | `TOWNMOUSE.md` |
| Intended users | People and agents working in both a shell and a browser on one host | `TOWNMOUSE.md`; `package.json` `description` |
| Canonical host | `Mac-mini.local` (macOS, account `floyd`) | `hostname`, `whoami` — checked 2026-11-15 |
| Canonical root | `/Volumes/Storage/townmouse` (resolved path, no symlink indirection) | `pwd -P` — checked 2026-11-15 |
| Repository | `https://github.com/CaptainPhantasy/townmouse.git` (`origin`, fetch+push) | `git remote -v` — checked 2026-11-15 |
| Active branch | `main` | `git branch --show-current` — checked 2026-11-15 |
| Last commit at entry | `a1977d4a7b784b192241b6e5f631563db9e9354b` (2026-11-15) | `git log -1` — checked 2026-11-15 |
| Licence | AGPL-3.0-only | `package.json` `"license"`; `LICENSE` |
| Homepage | `https://floydslabs.com` | `package.json` |

### Naming and ancestry

Townmouse is the **application**. **TerminalOne is the embedded terminal engine** and remains its own separate product (`CaptainPhantasy/TerminalOne`). Townmouse was seeded on 2026-11-14 from TerminalOne commit `dd0cbde6`, originally branch `dot/recover-terminalone-20261114`. That commit is engine ancestry; the workspace layer is Townmouse's own. Source: `TOWNMOUSE.md`.

---

## 2. Outcome and scope

### Goals (owner-stated, from `TOWNMOUSE.md`)

- One workspace holding both a real shell and real browser pages on the same host.
- The terminal is the anchor surface; the browser is a peer surface, not an embed.
- The browser workspace, agent browser, view/control grants and workspace interface are Townmouse's.
- Product chrome carries no engine branding; the app is Townmouse through the whole chrome.
- Three deliberate layouts — desktop sidebar, tablet rail, phone bottom navigation — with the behaviours described in `TOWNMOUSE.md` (single task surface on phone, on-screen keys for touch screens, the terminal and its keys filling the visible screen while typing).

### Explicit exclusions

- **No engine branding in product chrome.** Townmouse features do not go upstream into TerminalOne.
- Townmouse is not a TerminalOne skin, and TerminalOne is not the product.

### Recorded decisions

| Date | Decision | Source |
|---|---|---|
| 2026-11-14 | Seed the repo from TerminalOne `dd0cbde6` and build the workspace layer on top | `TOWNMOUSE.md` |
| 2026-11-15 | Keep the TerminalOne engine at the repository root for now; a future restructure should split `terminalone/` (vendored engine) from `workspace/` (product layer) behind one product server | `TOWNMOUSE.md` "Current Structure" — recorded as a **future** restructure, not done |
| 2026-06-17 | Port 11001 claimed for the engine, adjacent to harness-launcher (11000), avoiding ports 3000/5173 | `docs/reference/TerminalOne_Engine_SSOT.md` Key Decisions — still the effective default |
| 2026-11-15 | Project policy set to the bundled MegaFloyd standard because no `megafloyd.md` existed | This document §Policy provenance |
| 2026-11-27 | Townmouse gets its own service identity so it stops displacing TerminalOne on one Mac: launchd label `com.floyd.townmouse`, port 11002 (claimed in the fleet registry), launcher `townmouse`; 11001 stays with TerminalOne. Implemented on branch `fix/townmouse-service-identity` (commits `9c2b948`, `7bc4749`) and applied on the owner's Mac the same day. Not merged, not published at the time of this entry, so the default port on `main` is still 11001 | `/Volumes/SanDisk1Tb/TOWNMOUSE/stewardship/2026-11-27-launcher-collision/HANDOFF.md` |
| 2026-12-12 | Browser panes drive a real Chrome against a dedicated profile directory instead of a throwaway headless build, so sessions persist and the operator's own Chrome is never opened or reused. Released as 0.3.0 on branch `feat/dedicated-chrome-instance` (commit `b283533`). Engine resolution prefers an installed browser over Puppeteer's downloaded Chrome for Testing; `TOWNMOUSE_CHROME_APP` and `TOWNMOUSE_CHROME_PROFILE` set the application and profile; headless is opt-in and automatic in CI or on a host with no display | This session — code plus 62 unit and 47 agent-control tests; checked on the owner's Mac that a launched instance used a separate PID and profile while the operator's Chrome PID was unchanged |

### Unresolved choices

- Whether and when to perform the `terminalone/` + `workspace/` restructure. Owner has described it as a future direction, not a committed task.
- `docs/BETA_RELEASE_DISQUALIFIERS_2026-06-26.md` and `docs/BETA_RELEASE_READINESS_2026-06-26.md` describe release-blocking state as of 2026-06-26; which of those items remain open today is **unknown** (not re-verified in this entry).

---

## 3. Done — acceptance conditions

Owner requirements quoted from `TOWNMOUSE.md`; the check column names what would establish each. Items marked **proposed** are this document's suggested checks, not owner statements.

| ID | Requirement | Check | Status |
|---|---|---|---|
| R1 | A terminal and browser share one workspace on one host | Launch and use both surfaces in one session | not run this entry |
| R2 | Pane workspace (`/panes.html`) holds up to four live panes per tab, driven through `TOWNMOUSE_API` / `scripts/panes` | `npm run test:panes` | not run this entry |
| R3 | Three layouts render as described (desktop sidebar, tablet rail, phone bottom nav) | `npm test` (`tests/responsive-test.js`, `tests/commercial-layout.mjs`) | not run this entry |
| R4 | Phone: one task surface at a time; on-screen keys are ten across with a strip of further keys (changed 2026-12-12) | `tests/input-deck-ui.test.cjs`, `tests/input-deck.test.mjs` | not run this entry |
| R5 | Phone: nothing rearranges on a timer; with the keyboard up the terminal and its keys fill the visible screen, and the keyboard key brings the page back (replaced the seven-second collapse 2026-12-12) | `tests/input-deck-ui.test.cjs` | not run this entry |
| R6 | Session pill opens Sessions sheet with switching and New session; Tools is a grouped surface; Close terminal uses an in-design confirmation | `tests/workspace-journeys.cjs` | not run this entry |
| R7 | No engine branding anywhere in chrome | Visual inspection of shipped UI | not run this entry |
| R8 | Both mascot portraits shown uncropped (full figure = sidebar brand art, browser empty state, README; bust = SVG icon for favicon/PWA) | Inspect `public/brand/`, `public/icon-*.png`, README | not run this entry |
| R9 | Floyd's Labs neon-cats mark is a small labelled credit in the desktop sidebar and Tools sheet, linking to floydslabs.com | Inspect UI | not run this entry |
| R10 | Palette and type as specified (porcelain `#eef1f5`, ink `#202832`, line `#cbd2dc`, blue `#175cbb`, terminal `#14171b`; system sans for chrome, monospace in terminal) | Source + rendered check | not run this entry |
| R11 (**proposed**) | Full suite green before any release claim | `npm test` | not run this entry |

**Delivery states stay separate.** A green source test is not an installed service; an installed service is not a verified user flow. `TOWNMOUSE.md` §Status asserts these behaviours exist at 0.1.0 (reported), not verified during this entry.

---

## 4. Drift — what would leave the agreed scope

- Introducing TerminalOne branding into product chrome, or shipping Townmouse-only workspace features upstream into `CaptainPhantasy/TerminalOne`.
- Changing the default port away from `11001` without recording the claim (fleet port registry governs claims).
- Moving `README.md`, `TOWNMOUSE.md`, `DESIGN.md`, `CHANGELOG.md`, `SECURITY.md`, `LICENSE` or `assets/` out of the repository root: `package.json` `files[]` and `Dockerfile` `COPY` depend on those exact paths.
- Relocating `docs/panes.md`, `docs/browser-workspace.md` or `docs/PACKAGING.md`: all three are listed in `package.json` `files[]`.
- Treating the archived `docs/reference/TerminalOne_Engine_SSOT.md` as authority for Townmouse facts. It is engine-lineage reference; its "stripped terminal emulator, no browser workspace" architecture statement is **stale** as a description of this repository.
- Replacing the documented engine/product boundary with a rebrand.
- Committing `.runtime/`, `.quarantine/`, `.floyd/`, `**/.supercache`, `FLOYD.md` or `docs/HANDOFF.md` — all ignored intentionally (`.gitignore`).

### Stale evidence to re-check before reuse

| Document | Dated | Why stale for current claims |
|---|---|---|
| `docs/reference/TerminalOne_Engine_SSOT.md` | 2026-06-19 | Describes TerminalOne terminal-only clone; predates the Townmouse workspace layer |
| `docs/reference/repository_report.json` | governance bootstrap | Names project `TerminalOne`, "90%" completion from a code-only heuristic |
| `docs/BETA_RELEASE_EVIDENCE.md` | 2026-07-12 | Lists `test:input-guard`/`test:feature` scripts that no longer exist in `package.json`; server LOC 549 vs current 922 per `docs/PUNCHLIST.md` |
| `docs/reference/TerminalOne_ISSUES.md` | 2026-06-19 | "No open issues" for the engine at that date only |
| `.feature-manifest.md` content (now `docs/reference/feature-manifest.md`) | pre-workspace | Feature status claims contradicted by `docs/PUNCHLIST.md` (e.g. cursor/bell/scrollback marked DONE while hardcoded) |

---

## 5. Architecture

### Stack

- JavaScript, CommonJS.
- Node.js `>=22 <23` (`package.json` `engines`), pinned `22.18.0` in `.node-version`.
- Express HTTP + WebSocket (`ws`) + `node-pty` + `xterm.js` (engine layer, inherited).
- Single port serves HTTP and WebSocket: `const PORT = process.env.PORT || 11001` (`src/server.js:19`). Startup log: `Townmouse running at http://localhost:${PORT}` (`src/server.js:1075`).

### Townmouse-owned server modules (`src/`)

| File | Responsibility |
|---|---|
| `src/browser-workspace.js` | Browser workspace layer; owns the single browser instance |
| `src/chrome-profile.js` | Dedicated browser profile directory and window-mode decision |
| `src/workspace-panes.js` | Pane workspace, installed onto the app (`src/server.js:956`) |
| `src/attachments.js` | Attachments |
| `src/replay-text.js` | Replay text reconstruction |
| `src/request-boundary.js` | Trusted-origin boundary (`src/server.js:24`) |
| `src/shell-resolve.js` | Shell resolution |
| `src/server.js` | HTTP+WS server entry (`package.json` `main`) |

### Client surfaces (`public/`)

`index.html` (single workspace), `panes.html` + `panes.css` + `panes.mjs` (pane workspace), `workspace.css` + `workspace.mjs` (workspace UI), `clipboard-text.mjs`, `input-chunks.mjs`, `input-guard.mjs`, `service-worker.js`, `manifest.json`, icons, `brand/`, `features/`.

### Other components

- `native/TownmouseApp.swift` — native shell.
- `bin/townmouse` — CLI entry (`package.json` `bin`).
- `scripts/` — `node-runtime.sh`, `prepare-native.sh`, `install-service.sh`, `uninstall-service.sh`, `panes`, `run-hooks`, `t1.sh`.
- `start.sh` — launcher.

### Session/account boundary

Single-host, single-user local service. Trusted-origin enforcement via `TERMINALONE_TRUSTED_ORIGINS` (env var name is inherited from the engine and still uses the `TERMINALONE_` prefix).

### Dependencies outside the project

- Node.js 22.x on the host; `scripts/node-runtime.sh` resolves the runtime and can `doctor`/`repair` it.
- No remote services are required for the core workspace.

---

## 6. Location map

Policy, records and documents. Paths relative to `/Volumes/Storage/townmouse` on `Mac-mini.local` unless stated.

| Purpose | Location | Status |
|---|---|---|
| Behavioral policy | `MegaFloyd.md` | **created 2026-11-15** (see §Policy provenance) |
| Canonical SSOT | `docs/townmouse_SSOT.md` | this file |
| Docs root | `docs/` | existing |
| Reference material | `docs/reference/` | **created 2026-11-15** |
| Evidence | `docs/evidence/` | existing (screenshots + per-flow capture scripts) |
| Screenshots | `docs/screenshots/` | existing |
| STT research | `docs/stt-research/` | existing |
| Plans | `docs/plans/` | existing (`townmouse-visual-direction.md`) |
| Decisions | `docs/decisions/` | not created yet (decisions recorded here in §2) |
| Handoffs | `docs/handoffs/` | not created yet (`docs/HANDOFF.md` is gitignored by existing convention) |
| Exports | `docs/exports/` | not created yet |
| Quarantine | `.quarantine/` (gitignored) | existing; dated subfolders with `README.md` manifests |
| Runtime state (private, gitignored) | `.runtime/` (`server.pid`, `backups/`, `worktrees/`, `tmp/`, caches) | existing; excluded via `.git/info/exclude:9` |
| Build outputs | `node_modules/` (gitignored) | existing |

### Reference material in `docs/reference/`

| File | What it is | Moved from |
|---|---|---|
| `TerminalOne_Engine_SSOT.md` | Engine-lineage SSOT for TerminalOne as of 2026-06-19 | `SSOT/TerminalOne_SSOT.md` |
| `repository_report.json` | Governance-generated code-only heuristic report | `SSOT/repository_report.json` |
| `repository_report.md` | Governance report template (JSON skeleton) | `repository_report.md` |
| `TerminalOne_ISSUES.md` | Engine issue tracker (one resolved tablet-viewport item) | `Issues/TerminalOne_ISSUES.md` |
| `feature-manifest.md` | ShellFish-parity feature backlog and status | `.feature-manifest.md` |
| `shellfish-parity.md` | TerminalOne ↔ ShellFish parity backlog | `.shellfish-parity.md` |

### Intentionally left in place

| Item | Why |
|---|---|
| `README.md`, `LICENSE`, `CODEOWNERS`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `DESIGN.md`, `TOWNMOUSE.md` | Root entry points; `package.json` `files[]` and `Dockerfile` `COPY` reference `TOWNMOUSE.md`, `DESIGN.md`, `SECURITY.md`, `CHANGELOG.md`, `README.md`, `LICENSE`; README links `TOWNMOUSE.md` |
| `claude.md` (untracked) | Another harness's rulebook containing a verified fleet/environment location map. **Not behavioral authority for MegaFloyd** and not loaded as such. Left in place because it is live configuration for another tool; quarantining it would remove a capability the owner is using. See §6.1 |
| `scripts/SSOT/`, `scripts/Issues/` | Governance-bootstrap artifacts scoped to `scripts/`; regenerated by tooling, so relocating them risks breaking regeneration |
| `package-lock.json`, `npm-shrinkwrap.json`, `.node-version`, `.npmrc`, `.dockerignore`, `Dockerfile`, `start.sh`, `bin/`, `src/`, `public/`, `native/`, `assets/`, `tests/`, `.github/` | Build/config/source files required at root |

#### 6.1 On `claude.md`

`claude.md` is untracked, 13,530 bytes, modified 2026-11-15 13:09. It uses a "MUST/SHOULD/MAY" rule-number format addressed to a different agent harness. Per `MegaFloyd.md` §1 it is explicitly not loaded as behavioral authority. Its environment facts (host identities, fleet paths) are data that may be useful, but each would need its own live check before use, and its self-reported verification date is 2026-11-13.

Decision: left in place, recorded here. If the owner wants it retired from the repository, quarantine it to `.quarantine/<date>/` with a manifest — that is a reversible move and can be done on request.

---

## 7. Operations

### Verified commands (from `package.json`, executed-by-design, not all run this entry)

| Task | Command |
|---|---|
| Run dev/prod server | `npm start` → `scripts/node-runtime.sh exec src/server.js` |
| Full test suite | `npm test` |
| Unit slice | `npm run test:unit` |
| Panes slice | `npm run test:panes` |
| Voice routing | `npm run test:voice-routing` |
| Workspace journeys | `npm run test:workspace` |
| Runtime diagnosis | `npm run doctor` |
| Runtime repair | `npm run repair` |
| Install as service | `scripts/install-service.sh` |
| Uninstall service | `scripts/uninstall-service.sh` |

### Platform

macOS (`darwin`) on `Mac-mini.local`; Node 22.18.0 pinned; Python 3 available (used for this entry's file operations). Dockerfile present for container builds.

### Configuration

- Port: `PORT` env var, default `11001`.
- Trusted origins: `TERMINALONE_TRUSTED_ORIGINS` (inherited engine name).
- Runtime/caches: `.runtime/` (gitignored).
- Browser engine: an installed Chrome/Chromium/Edge/Brave is preferred; `TERMINALONE_CHROME` or `TOWNMOUSE_CHROME_APP` name a specific binary or application.
- Browser profile: `TOWNMOUSE_CHROME_PROFILE`, default `~/Library/Application Support/Townmouse/browser-profile` (macOS) or `~/.local/share/townmouse/browser-profile` (Linux). It holds live session cookies: treat it as a secret, and never commit it, back it up into the repo, or capture it in evidence.
- Agent logins: cookie jar at `<profile>/agent-session.json`, written when an agent tab closes and restored into each new agent tab. Human tabs are never saved from it.
- Browser ownership: `<profile>/owner.json` records the owning pid; a second server on the same account takes a port-suffixed profile instead of sharing one browser.
- Browser window mode: visible by default; `TOWNMOUSE_CHROME_HEADLESS=1` forces windowless. CI and Linux hosts without `DISPLAY`/`WAYLAND_DISPLAY` are windowless automatically.
- No secrets are recorded in this document. `.env` is gitignored.

### Recovery and rollback

- Source changes: `git` on `main`; revert by commit.
- Runtime: `npm run repair`, then `npm run doctor`.
- Backups: `.runtime/backups/` exists; **its restoration has not been verified** and must not be described as recoverable until a restore is actually exercised.
- This entry's document moves are recoverable by `git mv` reversal (see §8) — all moves are staged renames, so `git restore --staged --worktree .` plus restoring the source paths reverses them.

---

## 8. Evidence register (this entry)

| # | Claim | Type | Command / source | Result |
|---|---|---|---|---|
| E1 | No `megafloyd.md` in project root or ancestors | checked | `find . -maxdepth 3 -iname 'megafloyd.md'`; `ls /Volumes/Storage`, `ls /Volumes` | absent (cause `not_found`) |
| E2 | Host is `Mac-mini.local`, account `floyd` | checked | `hostname`, `whoami` | as stated |
| E3 | Root resolves to `/Volumes/Storage/townmouse` | checked | `pwd -P` | as stated |
| E4 | Project name is Townmouse, version 0.1.0 | checked | `package.json` via `python3 json` | as stated |
| E5 | Remotes and branch | checked | `git remote -v`, `git branch --show-current` | origin → `CaptainPhantasy/townmouse.git`, `main` |
| E6 | No tooling depends on the moved document paths | checked | `rg` over `tests/ scripts/ .github/ Dockerfile start.sh bin package.json` | no matches |
| E7 | Six documents moved without content change | checked | `git status --porcelain` | six `R` (rename) entries |
| E8 | References updated at expected counts | checked | Python replacement with expected-count assertions | 8 groups, 13 replacements, 0 mismatches |
| E9 | Emptied `SSOT/` and `Issues/` removed only after confirming empty | checked | `os.listdir` then `os.rmdir` | both `[]` then removed |
| E10 | Port default and startup message | checked | `rg 'PORT\|listen\(' src/server.js` | `11001`, `Townmouse running at http://localhost:${PORT}` |
| E11 | `TOWNMOUSE.md`/`DESIGN.md`/etc. are referenced by packaging | checked | `package.json` `files[]`, `Dockerfile:26`, `README.md:291,308` | referenced |
| E12 | Policy file written with all 18 sections | checked | `grep -c '^## ' MegaFloyd.md`; `wc -l -c MegaFloyd.md` | 18 sections, 466 lines, 88,774 bytes (measured after the E13 correction) |
| E13 | One transcription slip in the policy copy found and corrected | checked | `grep -n 'declared not-tools'` → corrected to "declared lack of tools" | fixed before commit |
| E14 | Full test suite passes | not run | — | **unknown** |

### Evidence invalidators

E1 becomes stale if a `megafloyd.md` is later added. E2–E3 change with host, account or mount. E6–E9 are one-time observations of the move. E12–E13 are invalidated by any later edit to `MegaFloyd.md`. E14 is unverified and must be replaced by an actual run before any "tests pass" claim.

---

## 9. Policy provenance

| Field | Value |
|---|---|
| Project policy path | `MegaFloyd.md` at project root (newly created) |
| Source of the copy | The complete bundled MegaFloyd standard supplied in the active session prompt on 2026-11-15 |
| Source version | The supplied standard carries no explicit version string; its provenance line cites the current owner instructions, the Software / Light-Color / Intelligence-Freedom essays, SuperFloyd's procedures, and verified tool/schema observations |
| Why copied from the bundled standard | No `megafloyd.md` existed in the project or its ancestors (E1), so `MegaFloyd.md` §P3 directs using the bundled standard |
| Copy completeness | All 18 sections reproduced verbatim, including the numbered tables and the R1/R1a/R2, P1–P7, S1, Q1–Q5, E1–E6, L1, C1, T1, M1, U1, MD1, V1, W1, D1–D2, B1 blocks |
| Known divergence | None outstanding. One transcription error ("declared not-tools") was corrected to "declared lack of tools" before commit (E13) |
| Content hash | Recorded at commit time in §10 rather than re-derived here |
| Prior editions | None. This is the first project policy for Townmouse |

The policy is not a governance approval token and required no registration or enrollment step.

---

## 10. Change log (append-only)

- **2026-11-15T15:44-05:00** — Project entry completed (MegaFloyd.md §§4–6):
  - Created `MegaFloyd.md` from the bundled standard (no project policy existed).
  - Created this canonical SSOT at `docs/townmouse_SSOT.md`.
  - Moved six misfiled governance/engine documents into `docs/reference/` as git renames; removed the emptied `SSOT/` and `Issues/` directories.
  - Updated all 13 references to the moved paths across five documents plus the moved engine SSOT itself.
  - Recorded the `claude.md` decision (left in place, not behavioral authority) and the `scripts/SSOT/`, `scripts/Issues/` decision (left in place, tool-regenerated).
  - Did **not** run `npm test`; no test or release claim is made by this entry.
