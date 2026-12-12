'use strict';
const os = require('os');
const path = require('path');

// The browser this workspace drives is a real Chrome instance with its own
// profile directory, not a throwaway headless build.
//
// Chrome's identity is its user-data-dir. A different directory is a different
// instance, so this one can run alongside the operator's own Chrome without
// touching it: separate process, separate cookies, separate logins. Pointing
// Townmouse at the operator's default profile is exactly the collision this
// module exists to prevent.
//
// The profile is persistent on purpose. A profile that keeps its cookies is the
// difference between an agent that stays signed in between runs and one that
// re-authenticates — or gets blocked — on every launch.

const APP_DIR = 'Townmouse';
const PROFILE_DIR = 'browser-profile';

function profileDir(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || os.homedir();

  const configured = env.TOWNMOUSE_CHROME_PROFILE;
  if (configured && configured.trim()) return configured.trim();

  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', APP_DIR, PROFILE_DIR);
  }
  if (platform === 'win32') {
    const base = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(base, APP_DIR, PROFILE_DIR);
  }
  const base = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(base, APP_DIR.toLowerCase(), PROFILE_DIR);
}

// Whether to run the browser without a window.
//
// Default is false: a person can watch the agent work, sign in when a site asks,
// and take the mouse when a step needs a human. Headless is opt-in, and implied
// only where there is no display to draw on.
function headless(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const flag = env.TOWNMOUSE_CHROME_HEADLESS;
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  if (env.CI === 'true') return true;
  // A container or headless server has no display, and a visible browser
  // cannot start there. Choosing the windowless mode beats failing to launch.
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return true;
  return false;
}

module.exports = { profileDir, headless, APP_DIR, PROFILE_DIR };
