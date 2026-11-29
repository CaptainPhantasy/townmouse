'use strict';

/*
 * How a test takes the owner's part.
 *
 * The server hands the owner cookie only to a real navigation: a request that
 * carries Sec-Fetch-Mode: navigate, which a browser sets on every request and
 * a plain HTTP client does not. It answers a bootstrap only from the owner's
 * page's own request, marked Sec-Fetch-Site: same-origin. A test that plays
 * the owner sends both, exactly as a browser does; a test that plays a program
 * sends neither.
 *
 * Opening the page goes through http.request, which leaves those headers
 * alone. Node's fetch rewrites Sec-Fetch-Mode to "cors", so it cannot mint the
 * cookie; it does pass Sec-Fetch-Site through, which is what the bootstrap
 * needs. Nothing is cached: the cookie belongs to one server run, so a test
 * that restarts the server asks again.
 */

const http = require('http');

const OWNER_COOKIE = 'townmouse_owner';

// What a browser puts on a top-level navigation.
function navigationHeaders() {
  return {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1'
  };
}

// What the owner's page puts on its own requests.
function pageHeaders(cookie, extra = {}) {
  return { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin', ...extra };
}

// Opens an owner page the way a browser does. Answers { status, cookie }, with
// the cookie empty when the server did not hand one.
function openOwnerPage(base, route = '/panes.html') {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname, port, path: route, method: 'GET', headers: navigationHeaders() }, (response) => {
      response.resume();
      response.on('end', () => {
        const set = response.headers['set-cookie'] || [];
        const line = set.find((value) => String(value).startsWith(`${OWNER_COOKIE}=`));
        resolve({ status: response.statusCode, cookie: line ? String(line).split(';')[0] : '' });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

// The owner cookie for the server at base, opened as a browser opens it.
async function ownerCookie(base, route = '/panes.html') {
  const { status, cookie } = await openOwnerPage(base, route);
  if (!cookie) throw new Error(`owner page did not set the owner cookie (HTTP ${status} for ${route})`);
  return cookie;
}

module.exports = { navigationHeaders, pageHeaders, openOwnerPage, ownerCookie, OWNER_COOKIE };
