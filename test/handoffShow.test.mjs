// Opening the Mac's live view from an ask puts what the ask was showing back in front, whatever came up since.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRest } from './fakeRest.mjs';
const db = await fakeRest();
const { showAsk } = await import('../dist/handoffAgent.js');
const { chromeShowing, describeShowing, onShow, tabToShow } = await import('../dist/handoffFront.js');
const { upMessage, linkLine, ASK_EXPIRED_ERROR } = await import('../dist/handoff.js');
after(() => db.close());

const T = (id, title = `page ${id}`) => ({ id, title, url: `https://x.example/${id}?token=secret` });
const W = (id, active, ...tabs) => ({ id, active, tabs: tabs.map((t) => T(t)) });
const paypal = { app: 'Google Chrome', tab: '7', known: ['1', '7'] };

test('an ask records the tab in front and every tab open then', () => {
  assert.deepEqual(chromeShowing('Google Chrome', [W('a', '7', '1', '7'), W('b', '9', '9')]),
    { app: 'Google Chrome', title: 'page 7', url: 'https://x.example/7?token=secret', tab: '7', known: ['1', '7', '9'] });
});

test('another tab, or another window, that came up since makes way for the recorded one', () => {
  assert.deepEqual(tabToShow(paypal, [W('a', '1', '1', '7')], false), { win: 'a', tab: '7' });
  assert.deepEqual(tabToShow(paypal, [W('b', '9', '9'), W('a', '7', '1', '7')], false), { win: 'a', tab: '7' });
  assert.equal(tabToShow(paypal, [W('a', '7', '1', '7')], false), 'front');
  assert.equal(tabToShow(paypal, [W('a', '1', '1')], false), 'gone');
  assert.equal(tabToShow({ app: 'NoMachine' }, [], false), 'none');
});

test('once he has started, a page his step opened stays in front, and an older one still makes way', () => {
  assert.equal(tabToShow(paypal, [W('pop', '20', '20'), W('a', '7', '1', '7')], true), 'his');
  assert.deepEqual(tabToShow(paypal, [W('a', '1', '1', '7')], true), { win: 'a', tab: '7' });
});

test('which asks opening it brings up', () => {
  const h = (o) => ({ target: 'mac-chrome', status: 'open', ...o });
  assert.equal(onShow(h(), false), 'show');
  assert.equal(onShow(h({ taps: 2 }), false), 'show');
  assert.equal(onShow(h({ taps: 2 }), true), 'leave');
  assert.equal(onShow(h(), true), 'show');
  assert.equal(onShow(h({ status: 'queued' }), false), 'open');
  assert.equal(onShow(h({ status: 'queued' }), true), 'leave');
  assert.equal(onShow(h({ status: 'cancelled', error: ASK_EXPIRED_ERROR }), false), 'revive');
  assert.equal(onShow(h({ status: 'cancelled', error: 'superseded: the session asked again' }), false), 'leave');
  assert.equal(onShow(h({ status: 'done' }), false), 'leave');
  assert.equal(onShow(h({ driver: 'session' }), false), 'leave');
  assert.equal(onShow(h({ target: 'pi-browser' }), false), 'leave');
});

let did;
const now = new Date().toISOString();
const mac = (wins) => ({ front: async () => 'Notes', wins: async () => wins, select: async (w, t) => { did.push(`select ${w}/${t}`); },
  raise: async (h) => { did.push(`raise ${h.id}`); },
  publish: async (h, extra) => { did.push(`publish ${h.id}`); Object.assign(db.tables.handoffs.find((r) => r.id === h.id), extra); } });
const row = (o) => ({ id: 'h', session: 's1', driver: null, target: 'mac-chrome', status: 'open', error: null, taps: 0, typed: 0,
  created_at: now, active_at: now, showing: paypal, ...o });
beforeEach(() => { did = []; db.tables = { handoffs: [], handoff_actions: [] }; });
const status = (id) => db.tables.handoffs.find((r) => r.id === id).status;

test('opening an ask selects its tab, then raises and pictures it', async () => {
  const h = row(); db.tables.handoffs = [h];
  assert.equal(await showAsk(h, false, mac([W('a', '1', '1', '7')])), null);
  assert.deepEqual(did, ['select a/7', 'raise h', 'publish h']);
  did = [];   // coming back to an open view does not raise over a system dialog he may be typing into
  await showAsk(h, true, mac([W('a', '7', '1', '7')]));
  assert.deepEqual(did, ['publish h']);
});

test('opening a queued ask takes the screen even from one just worked on, which goes back in the queue', async () => {
  const h = row({ status: 'queued' }); db.tables.handoffs = [h, row({ id: 'other', session: 's2' })];
  await showAsk({ ...h }, false, mac([W('a', '7', '1', '7')]));
  assert.equal(status('h'), 'open'); assert.equal(status('other'), 'queued');
});

test('opening an expired ask brings it back; not when its session has asked again since', async () => {
  const h = row({ status: 'cancelled', error: ASK_EXPIRED_ERROR }); db.tables.handoffs = [h];
  await showAsk({ ...h }, false, mac([W('a', '7', '1', '7')]));
  assert.equal(status('h'), 'open'); assert.equal(h.error, null);
  const old = row({ id: 'old', status: 'cancelled', error: ASK_EXPIRED_ERROR }); db.tables.handoffs = [old, row({ id: 'new' })]; did = [];
  assert.match(await showAsk({ ...old }, false, mac([])), /asked again/);
  assert.equal(status('old'), 'cancelled'); assert.deepEqual(did, []);
});

test('an ask that is over, or a step he is in the middle of, moves nothing on the Mac', async () => {
  const over = row({ status: 'done' }), mid = row({ id: 'm', taps: 3 }); db.tables.handoffs = [over, mid];
  assert.equal(await showAsk(over, false, mac([])), 'handoff is done');
  assert.equal(await showAsk(mid, true, mac([])), null);
  assert.deepEqual(did, []);
});

test('the session is told what is really in front, without the address query, and how to speak of it', () => {
  const m = upMessage('h', 'mac-chrome', chromeShowing('Google Chrome', [W('a', '7', '7')]));
  assert.match(m, /In front on the Mac's screen now .*"page 7" \(https:\/\/x\.example\/7\)/);
  assert.doesNotMatch(m, /secret|Handed to Jared/);
  assert.match(m, /\/handoff\/h\)/);
  assert.equal(describeShowing({ app: 'NoMachine' }), 'NoMachine');
  assert.doesNotMatch(linkLine('h', false), /live view of the Mac/);
});

test('an ask that cannot be put up leaves the one it displaced in front, and an expired one expired', async () => {
  const deps = { ...mac([W('a', '7', '1', '7')]), publish: async () => { throw new Error('the Mac is locked'); } };
  const h = row({ status: 'queued' }); db.tables.handoffs = [h, row({ id: 'other', session: 's2' })];
  await assert.rejects(showAsk({ ...h }, false, deps), /locked/);
  assert.equal(status('h'), 'queued'); assert.equal(status('other'), 'open');
  const old = row({ status: 'cancelled', error: ASK_EXPIRED_ERROR }); db.tables.handoffs = [old, row({ id: 'other', session: 's2' })];
  await assert.rejects(showAsk({ ...old }, false, deps), /locked/);
  assert.equal(status('h'), 'cancelled'); assert.equal(old.error, ASK_EXPIRED_ERROR); assert.equal(status('other'), 'open');
});
