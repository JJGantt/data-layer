// desk_sessions.surfaced_at: an incident session Jared answered goes on his own session list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const surfacedBy = (payload, { kind = 'follow_up', label = 'Incident: pi/x: broke' } = {}) => withRollback(async (c) => {
  await c.query(`insert into desk_sessions (id, worker, repo, status, label, started, last_seen)
                 values ('s1', 'pi-desk', 'health', 'resident', $1, now(), now())`, [label]);
  await c.query('insert into desk_commands (id, kind, payload) values (gen_random_uuid(), $1, $2)',
    [kind, JSON.stringify({ session: 's1', prompt: 'words', ...payload })]);
  return !!(await c.query(`select surfaced_at from desk_sessions where id = 's1'`)).rows[0].surfaced_at;
});

test('his own words mark an incident session, however they reach it', async () => {
  for (const via of [{ how: 'dictated', device: 'phone' }, { how: 'typed', device: 'desktop' }, { how: 'dictated', device: 'watch' },
    { how: 'orchestrator', request: 'r-1' }]) assert.equal(await surfacedBy({ via }), true, JSON.stringify(via));
  for (const kind of ['resume_session', 'resume_mirrored']) assert.equal(await surfacedBy({ via: { how: 'dictated' } }, { kind }), true, kind);
});

test('another session, the responder and a program do not', async () => {
  for (const p of [{}, { msg: 'm-1' }, { via: { how: 'session', from: 'pi-1' } }, { via: { how: 'orchestrator' } }]) {
    assert.equal(await surfacedBy(p), false, JSON.stringify(p));
  }
});

test('an ordinary session is never marked', async () => {
  assert.equal(await surfacedBy({ via: { how: 'dictated' } }, { label: 'Add bagels' }), false);
});
