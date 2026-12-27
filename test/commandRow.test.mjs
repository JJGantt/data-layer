// One command row written and waited on (feed_cats, bedroom_tv): inserted exactly once, and its end read
// from the row itself when the channel never delivers it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandRow } from '../dist/realtime.js';

// A stub of the supabase-js calls commandRow makes. `statuses` are what subscribe reports, in order.
function fakeSb({ statuses = ['SUBSCRIBED'], insertError = null, readRow = null } = {}) {
  const w = { inserts: [], removed: 0, tell: null, reads: 0 };
  w.inserted = new Promise((r) => { w.sawInsert = r; });
  w.sb = {
    channel: () => ({
      on(_, __, f) { w.tell = f; return this; },
      subscribe(f) { setImmediate(async () => { for (const s of statuses) await f(s); }); return this; },
    }),
    removeChannel: () => { w.removed++; },
    from: () => ({
      insert: async (row) => { w.inserts.push(row); w.sawInsert(); return { error: insertError }; },
      select: () => ({ eq: () => ({ maybeSingle: async () => { w.reads++; return { data: typeof readRow === 'function' ? readRow() : readRow, error: null }; } }) }),
    }),
  };
  return w;
}
const done = (r) => r.status !== 'pending';
const quiet = async (f) => { const e = console.error; const said = []; console.error = (...a) => said.push(a.join(' ')); try { return [await f(), said]; } finally { console.error = e; } };

test('resolves with the finished row the channel delivers, and stops the deadline', async () => {
  const w = fakeSb();
  const p = commandRow(w.sb, 't', 'c', 'id1', { id: 'id1' }, done, 5000, (m) => ({ failed: m }));
  await w.inserted;
  w.tell({ new: { id: 'id1', status: 'pending', claimed_by: 'pi' } });
  w.tell({ new: { id: 'id1', status: 'done' } });
  assert.deepEqual(await p, { id: 'id1', status: 'done' });
  assert.equal(w.inserts.length, 1);
  assert.equal(w.reads, 0);
});

test('a channel that reports SUBSCRIBED twice inserts the command once', async () => {
  const w = fakeSb({ statuses: ['SUBSCRIBED', 'SUBSCRIBED'], readRow: { status: 'pending' } });
  await commandRow(w.sb, 't', 'c', 'id1', { id: 'id1' }, done, 300, (m) => ({ failed: m }));
  assert.equal(w.inserts.length, 1);
});

test('a refused insert is the answer', async () => {
  const w = fakeSb({ insertError: { message: 'nope' } });
  assert.deepEqual(await commandRow(w.sb, 't', 'c', 'id1', { id: 'id1' }, done, 5000, (m) => ({ failed: m })), { failed: 'nope' });
});

test('an answer the channel never delivered is read at the deadline, and reported', async () => {
  const w = fakeSb({ readRow: { id: 'id1', status: 'done' } });
  const [row, said] = await quiet(() => commandRow(w.sb, 't', 'c', 'id1', { id: 'id1' }, done, 300, (m) => ({ failed: m })));
  assert.deepEqual(row, { id: 'id1', status: 'done' });
  assert.match(said.join('\n'), /never arrived on the channel/);
});

test('still unfinished at the deadline: the row as it stands, nothing reported here', async () => {
  const w = fakeSb({ readRow: { id: 'id1', status: 'pending', claimed_by: 'pi' } });
  const [row, said] = await quiet(() => commandRow(w.sb, 't', 'c', 'id1', { id: 'id1' }, done, 300, (m) => ({ failed: m })));
  assert.deepEqual(row, { id: 'id1', status: 'pending', claimed_by: 'pi' });
  assert.deepEqual(said, []);
});

test('a channel that fails to join still sends the command, and says so', async () => {
  const w = fakeSb({ statuses: ['CHANNEL_ERROR'], readRow: { id: 'id1', status: 'done' } });
  const [row, said] = await quiet(() => commandRow(w.sb, 't', 'c', 'id1', { id: 'id1' }, done, 300, (m) => ({ failed: m })));
  assert.equal(w.inserts.length, 1);
  assert.equal(row.status, 'done');
  assert.match(said[0], /did not join \(CHANNEL_ERROR\)/);
});

test('a command given up on before the channel joined is never sent late', async () => {
  const w = fakeSb({ readRow: null });
  let join;
  const sb = { ...w.sb, channel: () => ({ on() { return this; }, subscribe(f) { join = f; return this; } }) };
  const [r] = await quiet(() => commandRow(sb, 't', 'c', 'id1', { id: 'id1' }, done, 20, (m) => ({ failed: m })));
  assert.equal(r, null);
  await join('SUBSCRIBED');
  assert.equal(w.inserts.length, 0);
});
