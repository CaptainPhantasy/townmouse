'use strict';

// The owner's page proves itself before either bootstrap route hands over an
// owner key. The proof is two things a browser does and an ordinary program
// does not: the page was reached by a navigation (which is what mints the
// owner cookie, in server.js), and the request is the page's own (a browser
// marks it Sec-Fetch-Site: same-origin). A program that sets those details on
// purpose is not told apart from the page: nothing that only looks at an HTTP
// request can do that. So this closes the ordinary path, says plainly why a
// request was refused, and makes no further claim.

const AGENT_HINT = 'An agent uses the workspace token it already holds: `panes state` lists every pane and what you have on it, and `panes pane request <pane-id> --level control --message "why"` asks the owner for one of theirs.';
const TOO_OLD = 'Chrome 76, Safari 16.4 or Firefox 90, each or later';

function refusal(status, code, error) {
  return { status, body: { error, code } };
}

/**
 * The refusal for a request that may not be given an owner key, or null when
 * the request is the owner's page's own. Each message starts with the words
 * the terminal surface's page already recognises as an owner-session failure.
 */
function ownerPageRefusal(req) {
  if (req.get('Authorization')) {
    return refusal(403, 'AGENT_TOKEN', `Owner page required. An agent token is never given the owner's key. ${AGENT_HINT}`);
  }
  const site = req.get('Sec-Fetch-Site');
  if (!req.isOwner) {
    // A browser marks every request with Sec-Fetch-Site. A request without it
    // is either a program or a browser too old to identify its own requests.
    const fromABrowser = site !== undefined;
    return refusal(403, 'OWNER_PAGE_REQUIRED', fromABrowser
      ? `Owner page required. The owner's key is handed only to the owner's page, and this request did not come from one opened in a browser during this server run. A person seeing this in a browser should reload the page. ${AGENT_HINT}`
      : `Owner page required. The owner's key is handed only to the owner's page, opened in a browser, and this request did not come from one. ${AGENT_HINT} A person seeing this in a browser has one too old to identify its own requests: ${TOO_OLD}.`);
  }
  if (site !== 'same-origin') {
    return refusal(403, 'NOT_FROM_OWNER_PAGE', `Owner page required. The owner's key is handed only to a request made by the owner's own page (Sec-Fetch-Site: same-origin), and this one was not, so it was refused. A person seeing this in a browser should reload the page, and if it persists update the browser. ${AGENT_HINT}`);
  }
  return null;
}

module.exports = { ownerPageRefusal };
