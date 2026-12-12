import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isLocalDashboardHost,
  isLocalDashboardOrigin,
} from '../dashboard-security.mjs';

test('memory dashboard Host must be an exact loopback host and port', () => {
  assert.equal(isLocalDashboardHost('127.0.0.1:8765', 8765), true);
  assert.equal(isLocalDashboardHost('localhost:8765', 8765), true);
  assert.equal(isLocalDashboardHost('evil.example:8765', 8765), false);
  assert.equal(isLocalDashboardHost('localhost:9999', 8765), false);
  assert.equal(isLocalDashboardHost('localhost', 8765), false);
  assert.equal(isLocalDashboardHost('127.0.0.1:8765.evil.example', 8765), false);
});

test('memory dashboard browser Origin must match the local dashboard port', () => {
  assert.equal(isLocalDashboardOrigin('http://127.0.0.1:8765', 8765), true);
  assert.equal(isLocalDashboardOrigin('http://localhost:8765', 8765), true);
  assert.equal(isLocalDashboardOrigin('http://localhost:9999', 8765), false);
  assert.equal(isLocalDashboardOrigin('http://evil.example:8765', 8765), false);
  assert.equal(isLocalDashboardOrigin('https://localhost:8765', 8765), false);
  assert.equal(isLocalDashboardOrigin('http://user@localhost:8765', 8765), false);
});
