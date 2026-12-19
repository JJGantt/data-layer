// Which machine answers a home request, and when a HomePods failure on the Pi goes to the Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import { retryOnMac, forMac, timeoutText, closeOrphans } from '../dist/homeRequests.js';

const unreached = { ok: false, error: 'RuntimeError: no HomePod answered on the network' };

test('a HomePods request the Pi could not reach a speaker for is retried on the Mac', () => {
  assert.equal(retryOnMac('homepods', { op: 'play' }, unreached), true);
});

test('only once, only HomePods, only that failure', () => {
  assert.equal(retryOnMac('homepods', { op: 'play', on: 'mac' }, unreached), false);
  assert.equal(retryOnMac('roomba', { op: 'start' }, unreached), false);
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ok: true, text: 'playing' }), false);
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ok: false, error: 'RuntimeError: Living Room accepted the queue but did not start it within 15s' }), false);
});

const timedOut = { ok: false, error: 'TimeoutError (the HomePod did not answer in time)' };

test('a speaker that went quiet mid-command is retried on the Mac, for ops safe to send twice', () => {
  for (const op of ['play', 'status', 'volume', 'pause', 'resume']) assert.equal(retryOnMac('homepods', { op }, timedOut), true, op);
  for (const op of ['add', 'next', 'previous']) assert.equal(retryOnMac('homepods', { op }, timedOut), false, op);
  assert.equal(retryOnMac('homepods', { op: 'play', on: 'mac' }, timedOut), false);
});

test('never back to the Mac when the Mac was the one that failed', () => {
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ...timedOut, machine: 'mac' }), false);
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ...unreached, machine: 'mac' }), false);
});

test('the Mac alone answers Mac-only kinds and rows sent to it', () => {
  assert.equal(forMac({ kind: 'music_app', args: {} }), true);
  assert.equal(forMac({ kind: 'homepods', args: { op: 'play', on: 'mac' } }), true);
  assert.equal(forMac({ kind: 'homepods', args: { op: 'play' } }), false);
  assert.equal(forMac({ kind: 'roomba', args: null }), false);
});

test('a request with no answer says whether anyone took it', () => {
  assert.match(timeoutText('homepods', 90000, 'Jareds-MacBook-Air.local'), /^Jareds-MacBook-Air\.local took the request but gave no answer in 90s/);
  assert.match(timeoutText('homepods', 90000, null), /neither the Pi \(data-http\) nor the Mac \(home agent\) claimed it/);
  assert.match(timeoutText('music_app', 60000, undefined), /the Mac \(home agent\) is asleep/);
});

// A stub of the few supabase-js calls closeOrphans makes, over an in-memory table.
function fakeDb(rows) {
  return {
    rows,
    from() {
      const filters = [];
      let patch = null;
      const q = {
        select() { return q; },
        update(p) { patch = p; return q; },
        eq(k, v) { filters.push((r) => r[k] === v); return q; },
        is(k, v) { filters.push((r) => (r[k] ?? null) === v); return q; },
        gte(k, v) { filters.push((r) => r[k] >= v); return q; },
        then(res, rej) {
          const hit = rows.filter((r) => filters.every((f) => f(r)));
          if (patch) hit.forEach((r) => Object.assign(r, patch));
          return Promise.resolve({ data: hit, error: null }).then(res, rej);
        },
      };
      return q;
    },
  };
}

test('at start, a request this host claimed and never answered is closed as failed and reported', async () => {
  const now = new Date().toISOString();
  const db = fakeDb([
    { id: 'a', kind: 'homepods', args: { op: 'play' }, created_at: now, claimed_by: 'mac', done_at: null },
    { id: 'b', kind: 'homepods', args: { op: 'status' }, created_at: now, claimed_by: 'mac', done_at: now, result: { ok: true } },
    { id: 'c', kind: 'homepods', args: { op: 'play' }, created_at: now, claimed_by: 'pi', done_at: null },
    { id: 'd', kind: 'homepods', args: { op: 'play' }, created_at: '2020-01-01T00:00:00Z', claimed_by: 'mac', done_at: null },
  ]);
  const errors = [];
  const orig = console.error;
  console.error = (m) => errors.push(String(m));
  try { assert.equal(await closeOrphans('mac', db), 1); } finally { console.error = orig; }
  const [a, b, c, d] = db.rows;
  assert.ok(a.done_at);
  assert.equal(a.result.ok, false);
  assert.match(a.result.error, /restarted/);
  assert.deepEqual(b.result, { ok: true });
  assert.equal(c.done_at, null);
  assert.equal(d.done_at, null);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /a \(homepods play\).*never answered/);
});
