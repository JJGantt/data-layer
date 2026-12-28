// Session tools that fail say so: which failures are the caller's to correct, which are ours, and a saved command
// that is still there after a retry that never went out (src/toolFailure.ts, src/desk.ts).
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRest } from './fakeRest.mjs';

const db = await fakeRest();
const { toolFailure } = await import('../dist/toolFailure.js');
const { cancelPending, renameSession, retryDeadLetter, sessionTurns, setWall } = await import('../dist/desk.js');
after(() => db.close());
beforeEach(() => { db.refuse = null; db.tables = {}; });

test('a wrong argument is refused as one; a failure is an error; one already saved and reported is not reported again', async () => {
  assert.equal(toolFailure(await renameSession('3', ' ')).name, 'ValidationError');
  db.refuse = () => 'down';
  const wall = await setWall('home');
  assert.equal(wall.ok, false);
  assert.equal(toolFailure(wall).name, 'Error');
  assert.match(toolFailure(wall).message, /down/);
  assert.equal(toolFailure({ ok: false, error: 'x', saved: 'd1' }).name, 'ReportedError');
  assert.equal(toolFailure({ ok: false, error: 'x', saved: null }).name, 'ReportedError');
});

test('reading a session that was not named throws rather than answering with the refusal', async () => {
  await assert.rejects(sessionTurns(''), { name: 'ValidationError', message: /which session/ });
});

test('a cancel whose first answer was lost is still a cancel; one a machine took is not', async () => {
  const row = { id: 'c1', status: 'pending', detail: null };
  db.tables.desk_commands = [row];
  let n = 0;
  db.refuse = (m) => { if (m !== 'PATCH' || n++) return null; Object.assign(row, { status: 'error', detail: 'rerouted: silent' }); return 'connection lost'; };
  assert.deepEqual(await cancelPending('c1', 'silent'), { cancelled: true });
  db.refuse = null;
  db.tables.desk_commands = [{ id: 'c2', status: 'running', detail: 'claimed' }];
  assert.deepEqual(await cancelPending('c2', 'silent'), { cancelled: false, status: 'running', detail: 'claimed' });
});

test('a cancel that cannot be read is thrown as a command that may be running', async () => {
  db.refuse = () => 'down';
  await assert.rejects(cancelPending('c1', 'silent'), (e) => e.constructor.name === 'MayBeRunning' && /down/.test(e.message));
});

test('a saved command whose retry failed before anything was sent can be retried again', async () => {
  db.tables.desk_dead_letters = [{ id: 'd1', kind: 'open_session', machine: 'pi', retried: null, payload: { repo: 'x', prompt: 'do it' } }];
  db.refuse = (m, t) => (t === 'worker_presence' ? 'down' : null);
  await assert.rejects(retryDeadLetter('d1'), /down/);
  assert.equal(db.tables.desk_dead_letters[0].retried, null);
  assert.equal(db.tables.desk_commands?.length || 0, 0);
});
