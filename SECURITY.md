# Security Policy

## Or: Keep The Shell In The House And The Browser In The Town

Townmouse is a terminal and agent browser workspace. It runs a real shell and real browser pages on your machine, with your account's permissions — that is the whole point, and also the whole risk. It embeds TerminalOne as its terminal engine. Treat the workspace as an administrative tool for a host you trust.

Written in the garage in Brown County, Indiana. The coffee is terrible. The rules are not.

## Supported Versions

Security fixes land on `main`, or they do not land. Only the latest commit on the `main` branch is supported with security updates.

| Version | Supported          |
| ------- | ------------------ |
| main    | :white_check_mark: |
| < main  | :x:                |

## Reporting a Vulnerability

**Do not open a public issue for security vulnerabilities.** A public issue tells everyone, including the people you would rather not tell.

Report vulnerabilities privately via **GitHub Security Advisories**:

1. Go to the [Security tab](https://github.com/CaptainPhantasy/townmouse/security) on the Townmouse repository.
2. Click **Report a vulnerability**.
3. Describe the issue in detail: what is affected, how to reproduce it, and the potential impact.

### What to expect

- **Response:** Best-effort. No guaranteed SLA. We will not pretend otherwise.
- **Disclosure:** Coordinated disclosure — a fix will ship before the advisory is published.
- **Credit:** Reporters are credited in the advisory and changelog unless they request anonymity.

### Out of scope

- Issues in third-party dependencies (report upstream to the dependency maintainers)
- Social engineering or phishing attacks
- Physical access to the host machine
- Vulnerabilities that require the attacker to already have shell access to the machine running Townmouse

## Security model

- Townmouse binds to `127.0.0.1` by default. Keep it on loopback. An HTTPS proxy or tunnel in front must authenticate **every** request before it forwards it, including WebSocket upgrades. `TERMINALONE_TRUSTED_ORIGINS` allows an address; it does not add authentication.
- A terminal runs commands with your account's permissions. Browser tabs are isolated Chromium contexts, not your personal Safari or Chrome profile.
- View and control grants protect cooperative API clients. They are not a security boundary against a process that already has unrestricted access to the host.
- On the pane workspace, a pane the owner opens is Private to agents until the owner grants View only or Allow control from its header. The server enforces the level on every route and tells the owner's page from an agent by the key presented, never by a field in the request. An agent's own panes, and the Orchestrator pane, are every agent's to use.
- **What the per-pane setting holds against, and what it does not.** It holds against an agent's own key: the `panes` command, and the token in a pane's environment. It does not hold against a program on the same Mac that presents itself as the owner's page. The owner's key is handed only to a page reached by a navigation in a browser (`Sec-Fetch-Mode: navigate`) and only to that page's own request (`Sec-Fetch-Site: same-origin`), so a program making ordinary requests is refused and told what an agent does instead; a program that sends those details on purpose, or drives a real browser, is not told apart from the page, because nothing that looks only at an HTTP request can tell them apart. Separating agents from the owner at that level is the next stage.
- No route returns a password field's value: not the element catalog, not the result of a click or of typing, not the report of the focused element, and a password field cannot be waited on.
- Browser sessions and grants are held in memory; restarting the server closes them. At most 32 browser contexts can remain open.
- Browser audio, file upload/download dialogs, extensions, and password-manager integration are not provided.
- The request boundary accepts any port on a loopback hostname so a container can be published on a different host port. It still requires an exact same-origin `Origin`/`Host` match, so a page served from another local port cannot drive the server. A non-loopback hostname must be listed in `TERMINALONE_TRUSTED_ORIGINS` as an exact HTTPS origin.
- On macOS the server makes node-pty's `spawn-helper` executable inside its own installed package at startup. npm 12 does not run dependency install scripts by default, and the tarball does not carry the mode bit; without the repair every terminal fails. The change is a mode bit on a file inside the package the server is already running from.
- Browser panes use `TERMINALONE_CHROME` when set, otherwise Puppeteer's downloaded build, otherwise an installed Chrome, Chromium, Edge, or Brave. `GET /health` reports which one resolved. None of these are the user's personal profile.

*Townmouse is AGPL-3.0-only.*

---

*— Floyd's Labs, The Garage*
*"Bowser watches the router. We watch the door."*
