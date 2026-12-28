// What asking Jared for a step writes for the agent to act on (src/handoff.ts requestHandoff).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRest } from './fakeRest.mjs';
const db = await fakeRest({ worker_presence: 'worker' });
delete process.env.HUB_SESSION_ID;
const { agentWorker, hostWorker, requestHandoff } = await import('../dist/handoff.js');
after(() => db.close());

test('an ask names the Chrome tab it was given, so the agent brings that one to the front', async () => {
  const last_seen = new Date().toISOString();
  db.tables.worker_presence = [{ worker: agentWorker('mac-chrome'), last_seen }, { worker: hostWorker('mac-chrome'), last_seen }];
  let asked;
  db.refuse = (m, t, body) => { if (m === 'POST' && t === 'handoffs') { asked = [body].flat()[0]; return 'stop here'; } return null; };
  await assert.rejects(requestHandoff('mac-chrome', 'Sign in', { tab: '123', done_when: 'the dashboard shows' }), /stop here/);
  assert.equal(asked.tab, '123');
});
