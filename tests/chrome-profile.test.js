'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { profileDir, headless } = require('../src/chrome-profile');

test('the default profile is a Townmouse directory, not the operator Chrome one', () => {
  const dir = profileDir({ platform: 'darwin', env: {}, home: '/Users/someone' });
  assert.equal(dir, path.join('/Users/someone', 'Library', 'Application Support', 'Townmouse', 'browser-profile'));
  assert.ok(!dir.includes(path.join('Google', 'Chrome')), 'must never resolve inside the operator profile');
});

test('a configured profile path wins', () => {
  const dir = profileDir({ env: { TOWNMOUSE_CHROME_PROFILE: '/tmp/tm-profile' } });
  assert.equal(dir, '/tmp/tm-profile');
});

test('linux profile honours XDG_DATA_HOME', () => {
  const dir = profileDir({ platform: 'linux', env: { XDG_DATA_HOME: '/data' }, home: '/home/x' });
  assert.equal(dir, path.join('/data', 'townmouse', 'browser-profile'));
});

test('the browser is visible by default', () => {
  assert.equal(headless({ platform: 'darwin', env: {} }), false);
  assert.equal(headless({ platform: 'linux', env: { DISPLAY: ':0' } }), false);
});

test('CI and the explicit flag opt into headless', () => {
  assert.equal(headless({ env: { CI: 'true' } }), true);
  assert.equal(headless({ env: { TOWNMOUSE_CHROME_HEADLESS: '1' } }), true);
});

test('an explicit choice beats CI', () => {
  assert.equal(headless({ env: { CI: 'true', TOWNMOUSE_CHROME_HEADLESS: '0' } }), false);
});

test('a Linux host with no display runs windowless', () => {
  assert.equal(headless({ platform: 'linux', env: {} }), true);
  assert.equal(headless({ platform: 'linux', env: { DISPLAY: ':0' } }), false);
  assert.equal(headless({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }), false);
});
