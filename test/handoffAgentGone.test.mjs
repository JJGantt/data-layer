// drive_screen open refuses a screen whose agent is known to be gone (src/handoff.ts agentGone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentGone, agentWorker, hostWorker, goneMessage, beatFailureLevel, AGENT_BEAT_MS, AGENT_STALE_MS } from '../dist/handoff.js';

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

test('Mac targets keep the wait while the Mac itself beats: a broken agent ends in the reported timeout', () => {
  assert.equal(agentGone('mac-chrome', ago(2 * 3600_000), now), false);
  assert.equal(agentGone('mac-screen', ago(2 * 3600_000), now, ago(10_000)), false);
});

test('a machine that is not beating is gone for every target it serves (Mac asleep, Pi off the network)', () => {
  assert.equal(agentGone('mac-chrome', ago(33 * 60_000), now, ago(33 * 60_000)), true);
  assert.equal(agentGone('mac-screen', ago(33 * 60_000), now, ago(33 * 60_000)), true);
  assert.equal(agentGone('pi-browser', null, now, ago(5 * 86400_000)), true);
});

test('a fresh agent beat wins over a stale host beat, and no host row keeps the wait', () => {
  assert.equal(agentGone('mac-chrome', ago(10_000), now, ago(3600_000)), false);
  assert.equal(agentGone('mac-chrome', ago(3600_000), now, null), false);
  assert.equal(agentGone('pi-browser', null, now, null), false);
});

test('the refusal names the sleeping machine, and pi-browser points at mac-chrome', () => {
  assert.match(goneMessage('mac-chrome', ago(3600_000), ago(3600_000), now), /the Mac has not beaten since/);
  assert.match(goneMessage('pi-browser', null, ago(86400_000), now), /the Pi has not beaten since .*mac-chrome/);
  assert.match(goneMessage('pi-browser', ago(3600_000), ago(10_000), now), /its agent was last seen/);
});

test('each target beats its own row', () => {
  assert.equal(agentWorker('pi-browser'), 'handoff-pi-browser');
  assert.notEqual(agentWorker('mac-chrome'), agentWorker('pi-browser'));
  assert.equal(hostWorker('pi-browser'), 'pi-desk');
  assert.equal(hostWorker('mac-screen'), 'desk');
});

test('a failed beat is an occurrence until the row would go stale, then one error for the run', () => {
  const levels = [1, 2, 3, 4, 5].map(beatFailureLevel);
  assert.deepEqual(levels, ['warn', 'warn', 'error', null, null]);
  assert.equal((levels.indexOf('error') + 1) * AGENT_BEAT_MS, AGENT_STALE_MS);
});
