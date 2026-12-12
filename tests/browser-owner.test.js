'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pidAlive } = require('../src/browser-workspace');

test('our own process is alive', () => {
  assert.equal(pidAlive(process.pid), true);
});

test('pid 1 is alive even when signalling it is not permitted', () => {
  // Reaching pid 1 from a normal account returns EPERM rather than ESRCH.
  // EPERM proves the process exists; treating it as gone is the bug this
  // guards.
  assert.equal(pidAlive(1), true);
});

test('an absent or nonsense pid is not alive', () => {
  assert.equal(pidAlive(999999), false);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive(null), false);
});
