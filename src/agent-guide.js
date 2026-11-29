'use strict';

// The instruction sheet an agent receives when it connects to TownMouse.
//
// It describes the tools that exist and the permissions of the specific token
// that is asking. It never grants a capability: the caller already holds one,
// and the same endpoint is served to any holder of a pane token. Every claim
// here is checked against the routes in src/workspace-panes.js and
// scripts/panes — the guide is documentation, not an authorization layer.

const TOOLS = [
  {
    name: 'state',
    cli: 'panes state',
    purpose: 'Read the workspace: tabs, panes, limits, and each pane\'s program status, agent-reported status, and recent command jobs.',
    needs: 'nothing',
    returns: 'Host name, tabs with panes, active tab/pane, limits.'
  },
  {
    name: 'tab.create',
    cli: 'panes tab create --title TEXT [--activate]',
    purpose: 'Create a background workspace tab. It is not activated unless you ask, so the owner\'s view does not move.',
    needs: 'optional title; optional --activate',
    returns: 'The new tab.'
  },
  {
    name: 'tab.close',
    cli: 'panes tab close <tab-id>',
    purpose: 'Close a tab and every pane in it.',
    needs: 'tab id'
  },
  {
    name: 'pane.create',
    cli: 'panes pane create --tab <tab-id> --kind terminal|browser [--url URL] [--cwd PATH] [--title TEXT]',
    purpose: 'Add a terminal or browser pane to a tab. A tab holds at most four panes; a fifth is refused with an explanation.',
    needs: 'tab id, kind; optional url/cwd/title'
  },
  {
    name: 'pane.exec',
    cli: 'panes pane exec <pane-id> -- <command> [--wait-ms N]',
    purpose: 'Run one non-interactive command in the pane\'s working directory as a tracked job. Returns a job id, exit code, stdout and stderr. Use this when you need to know whether a command finished.',
    needs: 'pane id, command',
    returns: 'Job id, status (running|completed|failed), exitCode, stdout, stderr, truncation flags.'
  },
  {
    name: 'pane.job',
    cli: 'panes pane job <pane-id> <job-id>',
    purpose: 'Re-read a tracked job: still running, finished, its exit code, and its output so far.',
    needs: 'pane id and job id'
  },
  {
    name: 'pane.run',
    cli: 'panes pane run <pane-id> <command...>',
    purpose: 'Type a line into the interactive terminal and return recent output. This does not prove the command finished; use pane.exec for that.',
    needs: 'pane id, command text'
  },
  {
    name: 'pane.input',
    cli: 'panes pane input <pane-id> <text...>',
    purpose: 'Send raw text to the interactive terminal without a trailing newline.',
    needs: 'pane id, text'
  },
  {
    name: 'pane.keys',
    cli: 'panes pane keys <pane-id> <key...>',
    purpose: 'Press terminal keys, including modifiers: enter, esc, tab, ctrl+c, alt+x, up/down/left/right.',
    needs: 'pane id, one or more key names'
  },
  {
    name: 'pane.read',
    cli: 'panes pane read <pane-id> [--lines N] [--raw]',
    purpose: 'Read terminal output. Default is clean screen text; --raw returns the original escape sequences.',
    needs: 'pane id; optional line count'
  },
  {
    name: 'pane.wait',
    cli: 'panes pane wait <pane-id> [--match TEXT | --regex PATTERN | --idle MS | --state STATE] [--timeout MS]',
    purpose: 'Wait for a specific terminal condition, bounded by a timeout. Returns matched:true/false and why it stopped.',
    needs: 'pane id and at least one of match/regex/idle/state'
  },
  {
    name: 'pane.status',
    cli: 'panes pane status <pane-id> --state working|blocked|idle|done|unknown [--message TEXT]',
    purpose: 'Report your own status for a terminal pane. This is the agent-reported status, separate from whether the program is running.',
    needs: 'pane id, state'
  },
  {
    name: 'pane.request',
    cli: 'panes pane request <pane-id> --level view|control [--message TEXT] [--timeout MS] [--no-wait]',
    purpose: 'Ask the owner for access to one of the owner\'s panes. The ask appears on that pane, with your message, and the command waits for the answer. Use it when a refusal says the pane is Private or View only.',
    needs: 'pane id, and the level you need',
    returns: 'granted, declined, withdrawn, or still waiting when the timeout passes'
  },
  {
    name: 'browser.observe',
    cli: 'panes pane browser observe <pane-id> [--elements] [--max N]',
    purpose: 'Take a fresh screenshot with an observation label, and optionally a catalog of the controls on the page.',
    needs: 'browser pane id',
    returns: 'Observation id, capture time, viewport size, scroll offset, address, title, and (with --elements) controls with refs.'
  },
  {
    name: 'browser.elements',
    cli: 'panes pane browser elements <pane-id> [--max N]',
    purpose: 'Catalog controls by identity: role, name, value, state, box, and a ref you can act on. Works inside nested frames and open shadow roots.',
    needs: 'browser pane id'
  },
  {
    name: 'browser.click',
    cli: 'panes pane browser click <pane-id> (--ref e12 | --x N --y N [--observation N])',
    purpose: 'Click a control by ref (preferred) or by coordinate from a named observation. A coordinate from a stale observation is refused.',
    needs: 'browser pane id and ref, or x/y with the observation they came from'
  },
  {
    name: 'browser.type',
    cli: 'panes pane browser type <pane-id> <text...> [--ref e12] [--replace]',
    purpose: 'Type text, optionally into a specific control. --replace selects the existing content first instead of appending.',
    needs: 'browser pane id, text; optional ref'
  },
  {
    name: 'browser.key',
    cli: 'panes pane browser key <pane-id> <key...>',
    purpose: 'Press browser keys, including combinations such as Alt+M, Control+Shift+Tab.',
    needs: 'browser pane id, key names'
  },
  {
    name: 'browser.hover',
    cli: 'panes pane browser hover <pane-id> (--ref e12 | --x N --y N)',
    purpose: 'Move the pointer over a target without clicking.',
    needs: 'browser pane id and ref or coordinates'
  },
  {
    name: 'browser.drag',
    cli: 'panes pane browser drag <pane-id> --from-ref e12 --to-ref e15',
    purpose: 'Drag from one target to another inside the agent browser.',
    needs: 'browser pane id and two targets'
  },
  {
    name: 'browser.scroll',
    cli: 'panes pane browser scroll <pane-id> [--ref e12 | --selector CSS] [--dy N] [--dx N]',
    purpose: 'Scroll a named area. Without a target it scrolls the page; with one it scrolls that element\'s own scroll box.',
    needs: 'browser pane id; optional target and deltas'
  },
  {
    name: 'browser.select',
    cli: 'panes pane browser select <pane-id> --ref e12 --value V',
    purpose: 'Set the value of a select or input by ref.',
    needs: 'browser pane id, ref, value'
  },
  {
    name: 'browser.navigate',
    cli: 'panes pane browser navigate <pane-id> <url>',
    purpose: 'Open an http(s) address. The reply carries the new address and the new title.',
    needs: 'browser pane id, URL'
  },
  {
    name: 'browser.wait',
    cli: 'panes pane browser wait <pane-id> [--url URL | --text TEXT | --selector CSS | --value TEXT --ref e12] [--timeout MS]',
    purpose: 'Wait until the page reaches a condition, bounded by a timeout. Prefer this over sleeping.',
    needs: 'browser pane id, one condition, optional timeout'
  },
  {
    name: 'browser.text',
    cli: 'panes pane browser text <pane-id>',
    purpose: 'Read the page text, with an explicit flag when it was cut short.',
    needs: 'browser pane id'
  },
  {
    name: 'browser.dialog',
    cli: 'panes pane dialog <pane-id> --accept|--dismiss [--text VALUE]',
    purpose: 'Answer a page dialog that is waiting.',
    needs: 'browser pane id and an action'
  },
  {
    name: 'browser.sizing',
    cli: 'panes pane browser sizing <pane-id> fit|fixed [--width N] [--height N]',
    purpose: 'Choose whether the page resizes with the human viewer (fit) or keeps a fixed size (fixed), so the owner\'s window never rearranges it.',
    needs: 'browser pane id and mode'
  },
  {
    name: 'attach',
    cli: 'panes attach <file> [--pane <pane-id>] [--type MIME]',
    purpose: 'Upload a file to the workspace and optionally insert its path into a terminal pane.',
    needs: 'file path'
  },
  {
    name: 'session.list',
    cli: 'panes session list',
    purpose: 'List the shells agents started, as they stand in the owner\'s terminal row: each one\'s id, name, folder, how many windows are viewing it, and whether the owner is viewing it. The owner\'s own shells are not listed; ownerStarted says how many there are, and max is the limit. A session is named by its name, its id, or the start of its id.',
    needs: 'nothing',
    returns: 'The agent-started sessions, ownerStarted, the limit, and which session the owner is viewing when it is one of them.'
  },
  {
    name: 'session.create',
    cli: 'panes session create [--name TEXT] [--cwd PATH] [--activate]',
    purpose: 'Start a shell nobody is viewing yet. It is an agent\'s shell from the moment it starts, whatever the request says. It appears in the owner\'s row and does not change which shell the owner is looking at unless you pass --activate. At most ten shells run at once; a refused create says so, and says when none of them is one an agent may close.',
    needs: 'optional name, folder; optional --activate',
    returns: 'The new session.'
  },
  {
    name: 'session.rename',
    cli: 'panes session rename <session> --name TEXT',
    purpose: 'Give a shell an agent started a name the owner can read. On a shell the owner started it is refused with OWNER_ONLY. Names are unique and at most 40 characters.',
    needs: 'one of the agent-started sessions, new name'
  },
  {
    name: 'session.activate',
    cli: 'panes session activate <session>',
    purpose: 'Ask the owner\'s open Townmouse windows to show a shell an agent started. This moves the owner\'s view; use it only when they asked to see it. On a shell the owner started it is refused with OWNER_ONLY.',
    needs: 'one of the agent-started sessions'
  },
  {
    name: 'session.close',
    cli: 'panes session close <session>',
    purpose: 'End a shell an agent started, and anything still running in it. It cannot be undone. A window that was viewing it moves to another shell and says so. On a shell the owner started it is refused with OWNER_ONLY.',
    needs: 'one of the agent-started sessions'
  }
];

const CAPABILITIES = [
  {
    id: 'workspace',
    granted: true,
    summary: 'Use the workspace through the scoped pane token you already hold: create tabs, and open panes of your own. A pane an agent opened is every agent\'s to read and drive, including the Orchestrator pane.'
  },
  {
    id: 'owner.panes',
    granted: false,
    summary: 'See, read or drive a pane the owner opened. Each is Private until the owner gives View only (read) or Allow control (read and drive); a Private pane appears in state as an empty shape. Every pane\'s state says what you have on it under agentAccess, and a refusal names the level and the pane.request command to ask for more.'
  },
  {
    id: 'owner.surface',
    granted: false,
    summary: 'Close, resize, move or bring forward one of the owner\'s panes, or close a tab that holds one. These are the owner\'s whatever you were given on the pane.'
  },
  {
    id: 'browser.control',
    granted: true,
    summary: 'Drive browser panes you create or that the owner has given Allow control on.'
  },
  {
    id: 'browser.sharing',
    granted: false,
    summary: 'Change a pane\'s agent access, or answer an ask. Only the owner page can do this; an agent token is refused.'
  },
  {
    id: 'page.passwords',
    granted: false,
    summary: 'Read a password field\'s value. A catalog, an action\'s result and its focused-element report all return null with redacted: true for one, and it cannot be waited on. Typing into the field still works.'
  },
  {
    id: 'owner.page',
    granted: false,
    summary: 'Read or bootstrap the owner workspace token. An Authorization header is refused at the bootstrap routes.'
  },
  {
    id: 'shell-sessions',
    granted: true,
    summary: 'Start shells in the owner\'s terminal row, and list, name, show and close the shells agents started. A shell keeps running, with or without a viewer, until it is closed or the app stops; at most ten run at once.'
  },
  {
    id: 'owner.shells',
    granted: false,
    summary: 'Rename, show or close a shell the owner started, or see the owner\'s shells. session list holds the shells agents started and counts the rest as ownerStarted; a rename, show or close of one of the owner\'s is refused with OWNER_ONLY.'
  },
  {
    id: 'workspace.limits',
    granted: true,
    summary: 'Limits are enforced and unchanged: at most four panes per tab, 24 tabs, 24 terminal panes, 32 browser tabs.'
  }
];

function buildGuide(options = {}) {
  const cli = options.cli || { available: false };
  const lines = [];
  lines.push('TownMouse agent guide');
  lines.push('');
  lines.push('You are connected to a TownMouse workspace through a scoped agent token.');
  lines.push('This sheet tells you what you may do. It does not add permissions you were not granted.');
  lines.push('');
  lines.push('## Two ways to work');
  lines.push('');
  if (cli.available) {
    lines.push(`The native command-line tool is available in your terminal panes: ${cli.path || 'panes'}`);
    lines.push('It already holds the workspace token, so never copy or paste a token yourself.');
    lines.push('You can also call the HTTP API directly with the TOWNMOUSE_TOKEN environment variable.');
  } else {
    lines.push('The native command-line tool is not on PATH here. Call the HTTP API with TOWNMOUSE_API and TOWNMOUSE_TOKEN from the environment.');
  }
  lines.push('');
  lines.push('## Ground rules');
  lines.push('- Never activate or switch the owner\'s visible tab unless they asked you to.');
  lines.push('- A pane the owner opened is the owner\'s. `panes state` says what you have on every pane (agentAccess); when it is not enough, ask with pane.request instead of working around it.');
  lines.push('- To show the owner one of your own panes, report it with pane status and bring that pane forward with panes active.');
  lines.push('- A password field takes your typing and never gives a value back. Do not look for one; wait on a selector or on page text.');
  lines.push('- A shell you start keeps running after you stop looking. Close the shells you start when the owner is done with them.');
  lines.push('- A shell the owner started is the owner\'s: an agent cannot rename, show or close it, whatever else it has been given.');
  lines.push('- Prefer element refs from a fresh observation over coordinates.');
  lines.push('- A coordinate is only valid for the observation it came from; a stale one is refused.');
  lines.push('- Use a bounded wait instead of guessing that a page is ready after a pause.');
  lines.push('- "job completed" is the only proof a command finished. A typed line returning output is not proof.');
  lines.push('- Tokens go in the X-Townmouse-Token header, never in a URL, page text, or screenshot.');
  lines.push('');
  lines.push('## Tools');
  lines.push('');
  for (const tool of TOOLS) {
    lines.push(`### ${tool.name}`);
    lines.push(tool.purpose);
    lines.push(`CLI: ${tool.cli}`);
    lines.push(`Needs: ${tool.needs}`);
    if (tool.returns) lines.push(`Returns: ${tool.returns}`);
    lines.push('');
  }
  lines.push('## What this connection may do');
  lines.push('');
  for (const capability of CAPABILITIES) {
    lines.push(`- ${capability.granted ? 'ALLOWED' : 'NOT ALLOWED'}: ${capability.summary}`);
  }
  lines.push('');
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    cli,
    capabilities: CAPABILITIES,
    tools: TOOLS,
    text: lines.join('\n')
  };
}

module.exports = { buildGuide, TOOLS, CAPABILITIES };
