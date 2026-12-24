// A wait on a handoff (src/handoff.ts until): its own channel, and given up cleanly by its signal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until, watchDrive, driveStep, dropDrive } from '../dist/handoff.js';

/** The realtime client's rule: channel() hands back an open channel of the same name, whose .on throws once subscribed. */
function fakeClient() {
  const open = new Map();
  return {
    open, joins: 0,
    channel(name) {
      if (open.has(name)) return open.get(name);
      const ch = { name, subscribed: false, handlers: [],
        on(_e, _f, fn) { if (this.subscribed) throw new Error(`cannot add callbacks for ${name} after subscribe()`); this.handlers.push(fn); return this; },
        subscribe(cb) { this.subscribed = true; this.status = cb; cb('SUBSCRIBED'); return this; } };
      open.set(name, ch);
      this.joins++;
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

const deliver = (sb, row) => { for (const ch of [...sb.open.values()]) for (const fn of ch.handlers) fn({ new: { ...pending, status: 'open', ...row } }); };

test('every step of a drive waits on one channel, held between steps and closed when the drive ends', async () => {
  const sb = fakeClient(), deps = { sb, read: async () => pending };
  for (let seq = 1; seq <= 5; seq++) {
    const step = driveStep('d1', (r) => r.seq >= seq, undefined, 60_000, deps);
    deliver(sb, { seq });
    assert.equal((await step).seq, seq);
    assert.equal(sb.open.size, 1, 'the channel stays for the next step');
  }
  assert.equal(sb.joins, 1);
  const close = driveStep('d1', (r) => r.status === 'done', undefined, 60_000, deps);
  deliver(sb, { seq: 5, status: 'done' });
  await close;
  assert.equal(sb.open.size, 0);
});

test('an answer that arrives before the step starts waiting is not missed', async () => {
  const sb = fakeClient(), deps = { sb, read: async () => pending };
  watchDrive('d2', deps);
  deliver(sb, { seq: 1 });
  assert.equal((await driveStep('d2', (r) => r.seq > 0, undefined, 60_000, deps)).seq, 1);
  dropDrive('d2');
  assert.equal(sb.open.size, 0);
});

test('a step given up by its time limit leaves the drive its channel', async () => {
  const sb = fakeClient(), deps = { sb, read: async () => pending }, ac = new AbortController();
  const step = driveStep('d3', (r) => r.seq > 0, ac.signal, 60_000, deps);
  ac.abort(new Error('tap: no answer'));
  await assert.rejects(step, /tap: no answer/);
  const next = driveStep('d3', (r) => r.seq > 0, undefined, 60_000, deps);
  deliver(sb, { seq: 1 });
  await next;
  assert.equal(sb.joins, 1);
  dropDrive('d3');
});

test('a channel that errored or was closed under the drive is replaced at the next step', () => {
  const sb = fakeClient(), deps = { sb, read: async () => pending };
  for (const status of ['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED']) {
    watchDrive('d4', deps);
    const before = sb.joins;
    [...sb.open.values()][0].status(status);
    watchDrive('d4', deps);
    assert.equal(sb.joins, before + 1, status);
    assert.equal(sb.open.size, 1, status);
  }
  dropDrive('d4');
});

test('a channel caught deaf is reported and replaced, not kept for the steps after it', async () => {
  const sb = fakeClient(), said = [], { warn, error } = console;
  let row = pending;
  const deps = { sb, read: async () => row };
  console.warn = () => said.push('warn'); console.error = () => said.push('error');
  try {
    watchDrive('d5', deps);
    await new Promise((r) => setTimeout(r, 1_700)); // past the settle read
    row = { ...pending, status: 'open', seq: 1, updated_at: new Date().toISOString() }; // no event follows
    assert.equal((await driveStep('d5', (x) => x.seq > 0, undefined, 2_300, deps)).seq, 1);
    assert.deepEqual(said, ['error']);
    watchDrive('d5', deps);
    assert.equal(sb.joins, 2);
    dropDrive('d5');
  } finally { console.warn = warn; console.error = error; }
});

/** A drive on a settled channel whose answer lands just before its backstop read; `then` runs once it is answered.
 *  Returns what was logged by the end of the grace. */
async function earlyAnswer(id, then) {
  const sb = fakeClient(), said = [], { warn, error } = console;
  let row = pending;
  const deps = { sb, read: async () => row };
  console.warn = () => said.push('warn'); console.error = () => said.push('error');
  try {
    watchDrive(id, deps);
    await new Promise((r) => setTimeout(r, 1_700)); // past the settle read
    const step = driveStep(id, (x) => x.seq > 0, undefined, 300, deps);
    await new Promise((r) => setTimeout(r, 200));
    row = { ...pending, status: 'open', seq: 1, updated_at: new Date().toISOString() };
    assert.equal((await step).seq, 1);
    assert.ok(Date.now() - Date.parse(row.updated_at) < 1_000, 'answered at once, not after the grace');
    then(sb, row);
    await new Promise((r) => setTimeout(r, 2_100));
    const joins = sb.joins;
    watchDrive(id, deps);
    return { said, replaced: sb.joins > joins };
  } finally { dropDrive(id); console.warn = warn; console.error = error; }
}

test('an answer the backstop reads while its event is in flight reports nothing once the event arrives', { concurrency: false }, async () => {
  assert.deepEqual(await earlyAnswer('e1', (sb, row) => deliver(sb, row)), { said: [], replaced: false });
});

test('an answer the backstop reads early whose event never arrives is a deaf channel, replaced', { concurrency: false }, async () => {
  assert.deepEqual(await earlyAnswer('e2', () => {}), { said: ['error'], replaced: true });
});

test('a drive that ends before the event is due leaves an occurrence', { concurrency: false }, async () => {
  assert.deepEqual((await earlyAnswer('e3', () => dropDrive('e3'))).said, ['warn']);
});

/** A drive whose channel is up before its row is written. `table.row` is that row, null until it is. */
async function watchedBeforeInsert(id, then) {
  const sb = fakeClient(), said = [], { warn, error } = console;
  const table = { row: null, reads: 0 };
  let inserted;
  const deps = { sb, inserted: new Promise((r) => { inserted = r; }), read: async () => {
    table.reads++;
    if (!table.row) throw new Error('Cannot coerce the result to a single JSON object');
    return table.row;
  } };
  console.warn = (m) => said.push(m); console.error = (m) => said.push(m);
  try {
    watchDrive(id, deps);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(table.reads, 0, 'the row is not read before it is written');
    await then({ table, inserted, deps });
    return said;
  } finally { dropDrive(id); console.warn = warn; console.error = error; }
}

test('a drive whose channel is up before its row is written reads it once it is, and reports nothing', { concurrency: false }, async () => {
  assert.deepEqual(await watchedBeforeInsert('i1', async ({ table, inserted, deps }) => {
    table.row = { ...pending, status: 'open', seq: 1 }; // answered with no event delivered
    inserted();
    assert.equal((await driveStep('i1', (r) => r.seq > 0, AbortSignal.timeout(1_000), 60_000, deps)).seq, 1);
  }), []);
});

test('a row still missing after its insert is reported', { concurrency: false }, async () => {
  const said = await watchedBeforeInsert('i2', async ({ inserted }) => {
    inserted();
    await new Promise((r) => setTimeout(r, 50));
  });
  assert.equal(said.length, 1);
  assert.match(said[0], /read on subscribe failed/);
});

test('a drive dropped because its insert failed reads and reports nothing', { concurrency: false }, async () => {
  assert.deepEqual(await watchedBeforeInsert('i3', async ({ table, inserted }) => {
    dropDrive('i3');
    inserted();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(table.reads, 0);
  }), []);
});
