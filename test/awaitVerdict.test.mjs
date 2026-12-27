// A session host's verdict on a command (desk.ts awaitVerdict). A verdict read as silence sends the work to
// another machine as well, so the row itself is read before silence is concluded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitVerdict } from '../dist/desk.js';

function fakeSb({ join = 'SUBSCRIBED', rows = [] } = {}) {
  const w = { reads: 0, removed: 0, tell: null };
  w.sb = {
    channel: () => ({ on(_, __, f) { w.tell = f; return this; }, subscribe(f) { setImmediate(() => f(join)); return this; } }),
    removeChannel: async () => { w.removed++; },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: rows[Math.min(w.reads++, rows.length - 1)] ?? null, error: null }) }) }) }),
  };
  return w;
}
const pending = { status: 'pending', detail: null };
const said = async (f) => {
  const { error, warn } = console, out = [];
  console.error = (...a) => out.push(a.join(' ')); console.warn = () => {};
  try { return [await f(), out]; } finally { console.error = error; console.warn = warn; }
};

test('the verdict the channel delivers is the answer', async () => {
  const w = fakeSb();
  const v = awaitVerdict('c1', async () => { setTimeout(() => w.tell({ new: { status: 'done', detail: 'started' } }), 5); return null; }, w.sb, 5000);
  assert.deepEqual(await v, { state: 'done', detail: 'started' });
  assert.equal(w.removed, 1);
});

test('a command that could not be written is an error at once', async () => {
  const w = fakeSb();
  assert.deepEqual(await awaitVerdict('c1', async () => 'refused', w.sb, 5000), { state: 'error', detail: 'refused' });
  assert.equal(w.removed, 1);
});

test('with no channel the row is read until it has the verdict, not given up on at once', async () => {
  const w = fakeSb({ join: 'CHANNEL_ERROR', rows: [pending, pending, { status: 'done', detail: 'started' }] });
  const [v] = await said(() => awaitVerdict('c1', async () => null, w.sb, 5000, 5));
  assert.deepEqual(v, { state: 'done', detail: 'started' });
});

test('a verdict a deaf channel never delivered is read at the end, and reported', async () => {
  const w = fakeSb({ rows: [{ status: 'error', detail: 'not signed in' }] });
  const [v, out] = await said(() => awaitVerdict('c1', async () => null, w.sb, 20));
  assert.deepEqual(v, { state: 'error', detail: 'not signed in' });
  assert.match(out.join('\n'), /never arrived on the channel/);
});

test('a row still pending at the end is unconfirmed', async () => {
  const w = fakeSb({ rows: [pending] });
  const [v, out] = await said(() => awaitVerdict('c1', async () => null, w.sb, 20));
  assert.equal(v.state, 'unconfirmed');
  assert.deepEqual(out, []);
});
