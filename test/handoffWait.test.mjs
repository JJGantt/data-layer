// A wait on a handoff (src/handoff.ts until): its own channel, and given up cleanly by its signal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until } from '../dist/handoff.js';

/** The realtime client's rule: channel() hands back an open channel of the same name, whose .on throws once subscribed. */
function fakeClient() {
  const open = new Map();
  return {
    open,
    channel(name) {
      if (open.has(name)) return open.get(name);
      const ch = { name, subscribed: false, handlers: [],
        on(_e, _f, fn) { if (this.subscribed) throw new Error(`cannot add callbacks for ${name} after subscribe()`); this.handlers.push(fn); return this; },
        subscribe(cb) { this.subscribed = true; cb('SUBSCRIBED'); return this; } };
      open.set(name, ch);
      return ch;
    },
    removeChannel(ch) { open.delete(ch.name); },
  };
}
const pending = { id: 'h', status: 'new', seq: 0 };

test('a wait given up by its signal closes its channel and rejects with the reason', async () => {
  const sb = fakeClient(), ac = new AbortController();
  const w = until('h', (r) => r.seq > 0, 60_000, ac.signal, { sb, read: async () => pending });
  assert.equal(sb.open.size, 1);
  ac.abort(new Error('tap: no answer'));
  await assert.rejects(w, /tap: no answer/);
  assert.equal(sb.open.size, 0);
});

test('a second wait on the same handoff, the first still open, gets a channel of its own (#1817)', async () => {
  const sb = fakeClient();
  const a = until('h', (r) => r.seq > 1, 60_000, undefined, { sb, read: async () => pending });
  const b = until('h', (r) => r.seq > 0, 60_000, undefined, { sb, read: async () => pending });
  assert.equal(sb.open.size, 2);
  for (const ch of [...sb.open.values()]) for (const fn of ch.handlers) fn({ new: { ...pending, seq: 1 } });
  assert.equal((await b).seq, 1);
  assert.equal(sb.open.size, 1, 'the finished wait closed its channel; the other still waits');
  for (const ch of [...sb.open.values()]) for (const fn of ch.handlers) fn({ new: { ...pending, seq: 2 } });
  assert.equal((await a).seq, 2);
  assert.equal(sb.open.size, 0);
});

test('a signal already given up never opens a wait that stays', async () => {
  const sb = fakeClient(), ac = new AbortController();
  ac.abort(new Error('gone'));
  await assert.rejects(until('h', () => false, 60_000, ac.signal, { sb, read: async () => pending }), /gone/);
  assert.equal(sb.open.size, 0);
});

test('a change in the join window, never delivered by realtime, is read once the channel settles, not left to the backstop', async () => {
  const sb = fakeClient();
  let row = pending;
  const warns = [];
  const warn = console.warn;
  console.warn = (m) => warns.push(m);
  try {
    const t = Date.now();
    const w = until('h', (r) => r.seq > 0, 60_000, undefined, { sb, read: async () => row });
    await new Promise((r) => setTimeout(r, 200));
    row = { ...pending, status: 'open', seq: 1 }; // landed after the subscribe-time read; no event follows
    const got = await w;
    assert.equal(got.status, 'open');
    assert.ok(Date.now() - t < 3_000, 'answered by the settle read, well before the backstop');
    assert.equal(sb.open.size, 0);
    assert.deepEqual(warns, []);
  } finally { console.warn = warn; }
});

test('a wait answered by realtime cancels its settle read', async () => {
  const sb = fakeClient();
  let reads = 0;
  const w = until('h', (r) => r.seq > 0, 60_000, undefined, { sb, read: async () => { reads++; return pending; } });
  for (const ch of [...sb.open.values()]) for (const fn of ch.handlers) fn({ new: { ...pending, seq: 1 } });
  await w;
  await new Promise((r) => setTimeout(r, 1_700));
  assert.equal(reads, 1, 'only the subscribe-time read ran');
});
