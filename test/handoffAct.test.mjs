// Actions on a handoff's screen: one at a time, in order, and only on a screen their sender had seen.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRest } from './fakeRest.mjs';
process.env.HANDOFF_SETTLE_MS = '1';
const db = await fakeRest();
const { act, answering, screens, mustBeFront } = await import('../dist/handoffAgent.js');
const { inOrder, Shots } = await import('../dist/handoffShots.js');
const { encodePng } = await import('../dist/pngDiff.js');
after(async () => { await db.close(); setTimeout(() => process.exit(), 50).unref(); });

const plain = (shade) => encodePng({ width: 20, height: 20, channels: 3, data: Buffer.alloc(1200, shade) });
answering.push('pi-browser');
let shade, did, busy, onTap;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const input = async (what) => {
  if (busy) did.push('OVERLAP');
  busy = true; did.push(what); await wait(10); busy = false; onTap?.(what);
};
screens.set('pi-browser', {
  shot: async () => ({ png: plain(shade), width: 20, height: 20, rect: { x: 0, y: 0, w: 20, h: 20 }, focus: null }),
  tap: (h, r, x) => input(`tap ${x}`), type: (h, t) => input(`type ${t}`), key: (h, k) => input(`key ${k}`),
});
let n = 0;
const send = (o) => {
  const a = { id: `a${++n}`, handoff: 'h', target: 'pi-browser', full: true, source: null, x: 0.5, y: 0.5, ...o };
  db.tables.handoff_actions.push(a);
  return act({ ...a }).then(() => a);
};
const h = () => db.tables.handoffs[0];
beforeEach(async () => {
  shade = 10; did = []; busy = false; onTap = null;
  db.tables = { handoffs: [{ id: 'h', target: 'pi-browser', driver: 'session', session: null, status: 'open', seq: 0, taps: 0, typed: 0, whole: false }], handoff_actions: [] };
  await send({ kind: 'refresh' });   // screenshot 1, the one the actions are made on
  assert.equal(h().seq, 1);
});

test('a second tap made on a screen the first one replaced is not done', async () => {
  onTap = () => { shade = 200; };   // the first tap brings up another page
  const [a, b] = await Promise.all([send({ kind: 'tap', seq: 1, x: 0.1 }), send({ kind: 'tap', seq: 1, x: 0.2 })]);
  assert.deepEqual(did, ['tap 0.1']);
  assert.ok(!a.error);
  assert.match(b.error, /screen changed/);
  assert.equal(h().taps, 1);
  await send({ kind: 'tap', seq: h().seq, x: 0.3 });   // made on the screen he was then sent
  assert.deepEqual(did, ['tap 0.1', 'tap 0.3']);
});

test('quick taps on a screen that stays the same are all done, in order, and all counted', async () => {
  await Promise.all([0.1, 0.2, 0.3, 0.4].map((x) => send({ kind: 'tap', seq: 1, x })));
  assert.deepEqual(did, ['tap 0.1', 'tap 0.2', 'tap 0.3', 'tap 0.4']);
  assert.equal(h().taps, 4);
});

test('text sent just before done is typed before the handoff ends, and nothing is typed after', async () => {
  const [, , late] = await Promise.all([send({ kind: 'text', seq: 1, text: 'abc' }), send({ kind: 'done' }), send({ kind: 'text', seq: 1, text: 'x' })]);
  assert.deepEqual(did, ['type abc']);
  assert.equal(h().status, 'done');
  assert.match(late.error, /handoff is done/);
});

test('an action on a screenshot this agent does not hold is dropped, and one without a number uses the newest', async () => {
  assert.match((await send({ kind: 'tap', seq: 99 })).error, /no screenshot to check against/);
  assert.deepEqual(did, []);
  await send({ kind: 'tap', seq: null, x: 0.6 });
  assert.deepEqual(did, ['tap 0.6']);
});

test('an action that fails is marked with why, is not counted, and does not hold up the next', async () => {
  onTap = (w) => { if (w === 'tap 0.1') throw new Error('no window'); };
  const [a] = await Promise.all([send({ kind: 'tap', seq: 1, x: 0.1 }), send({ kind: 'tap', seq: 1, x: 0.2 })]);
  assert.match(a.error, /no window/);
  assert.deepEqual(did, ['tap 0.1', 'tap 0.2']);
  assert.equal(h().taps, 1);
});

test('a handoff ended from outside while its picture is taken lets the next ask in line open', async () => {
  h().status = 'open';
  db.tables.handoffs.push({ id: 'next', target: 'pi-browser', driver: null, session: null, status: 'queued', seq: 0, taps: 0, typed: 0, whole: false, created_at: '2026-12-27T00:00:00Z' });
  onTap = () => { h().status = 'failed'; };   // the session gave up on it
  await send({ kind: 'tap', seq: 1 });
  assert.equal(h().status, 'failed');
  assert.equal(db.tables.handoffs[1].status, 'open');
});

test('the line for one handoff does not hold up another', async () => {
  const turn = inOrder(), order = [];
  let go; const gate = new Promise((r) => { go = r; });
  const slow = turn('a', async () => { await gate; order.push('a1'); });
  const next = turn('a', async () => { order.push('a2'); });
  await turn('b', async () => { order.push('b'); });
  go(); await slow; await next;
  assert.deepEqual(order, ['b', 'a1', 'a2']);
});

test('only the last few screenshots of a handoff are held', () => {
  const s = new Shots(3);
  for (let i = 1; i <= 100; i++) s.put('h', i, `p${i}`);
  assert.equal(s.at('h', 97), undefined);
  assert.equal(s.at('h', 98), 'p98');
  assert.equal(s.at('h'), 'p100');
  s.drop('h');
  assert.equal(s.at('h'), undefined);
});

test('input goes ahead after a failed raise only when the app is in front anyway', async () => {
  await mustBeFront('Messages', 'no answer in 10 s', async () => 'Messages');
  await assert.rejects(mustBeFront('Messages', 'no answer in 10 s', async () => 'Terminal'), /could not bring Messages.*Terminal is there.*nothing was done/);
  await assert.rejects(mustBeFront('Messages', 'x', async () => null), /nothing was done/);
});

test('a tap aimed on the watch is dropped when something came up over its spot, and lands elsewhere on that screen', async () => {
  const W = 200, paint = (dialog) => {
    const data = Buffer.alloc(W * W * 3, 240);
    if (dialog) for (let y = 90; y < 110; y++) data.fill(20, (y * W + 90) * 3, (y * W + 110) * 3);
    return encodePng({ width: W, height: W, channels: 3, data });
  };
  const old = screens.get('pi-browser');
  let dialog = false;
  screens.set('pi-browser', { ...old, shot: async () => ({ png: paint(dialog), width: W, height: W, rect: { x: 0, y: 0, w: W, h: W }, focus: null }) });
  try {
    await send({ kind: 'refresh' });
    const seq = h().seq;
    dialog = true;
    assert.match((await send({ kind: 'tap', seq, full: false, x: 0.5, y: 0.5 })).error, /screen changed/);
    assert.deepEqual(did, []);
    assert.equal(h().taps, 0);
    assert.ok(h().seq > seq);   // he is sent the screen as it is now
    await send({ kind: 'tap', seq, full: false, x: 0.1, y: 0.1 });
    await send({ kind: 'tap', seq, full: true, x: 0.5, y: 0.5 });   // the phone's rule is the whole screen alone
    assert.deepEqual(did, ['tap 0.1', 'tap 0.5']);
  } finally { screens.set('pi-browser', old); }
});
