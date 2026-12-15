// drive_screen open refuses a screen whose agent is known to be gone (src/handoff.ts agentGone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentGone, agentWorker, AGENT_STALE_MS } from '../dist/handoff.js';

const now = Date.parse('2026-12-15T01:12:22Z');
const ago = (ms) => new Date(now - ms).toISOString();

test('pi-browser with a stale beat is gone', () => {
  assert.equal(agentGone('pi-browser', ago(AGENT_STALE_MS + 1000), now), true);
  assert.equal(agentGone('pi-browser', ago(2 * 3600_000), now), true);
});

test('pi-browser with a fresh beat is not gone', () => {
  assert.equal(agentGone('pi-browser', ago(30_000), now), false);
  assert.equal(agentGone('pi-browser', ago(AGENT_STALE_MS - 1000), now), false);
});

test('no beat yet keeps the wait (an agent not on this build has never beaten)', () => {
  assert.equal(agentGone('pi-browser', null, now), false);
  assert.equal(agentGone('pi-browser', undefined, now), false);
});

test('Mac targets keep the wait whatever the beat says: the Mac can be waking', () => {
  assert.equal(agentGone('mac-chrome', ago(2 * 3600_000), now), false);
  assert.equal(agentGone('mac-screen', ago(2 * 3600_000), now), false);
});

test('each target beats its own row', () => {
  assert.equal(agentWorker('pi-browser'), 'handoff-pi-browser');
  assert.notEqual(agentWorker('mac-chrome'), agentWorker('pi-browser'));
});
