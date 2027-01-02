// Timers on the floor lamp (src/timerLamp.ts, src/goveeLamp.ts): what it shows, who drives it, and that the lamp goes
// back to how it was. The lamp and the row are stand-ins; the packets are checked against ones the lamp itself sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TimerLamp, frameAt, colorAt, flashAt, pick, toTimer, RING_MS, STALE_MS } from '../dist/timerLamp.js';
import { GoveeLamp, showsTimer, packet, colorPackets, parseStatus, difference } from '../dist/goveeLamp.js';

const hex = (b64) => Buffer.from(b64, 'base64').toString('hex');
const dark = [0, 0, 0];
const STATUS = { state: { onOff: 0, brightness: 50, colorTemInKelvin: 0, color: { r: 0, g: 0, b: 255 }, result: 1 }, op: { command: [
  'qgUVAAAAAAAAAAAAAAAAAAAAALo=', 'qqUBZAAA/2QAAP9kAAD/AAAAAJU=', 'qqUCZAAA/2QAAP9kAAD/AAAAAJY=', 'qqUDZAAA/2QAAP80ZGRkAAAAAFw='] } };
const BEFORE = parseStatus(STATUS);
const LEFT = { ...BEFORE, on: true, brightness: 100, sections: Array(8).fill([100, 255, 0, 0]) };   // as a timer leaves it

test('the lit part drains, green to yellow to red', () => {
  assert.deepEqual(frameAt(1), Array(8).fill([0, 255, 0]));
  assert.deepEqual(frameAt(0.5), [...Array(4).fill([255, 180, 0]), ...Array(4).fill(dark)]);
  assert.deepEqual(frameAt(0), Array(8).fill(dark));
  assert.deepEqual(colorAt(0), [255, 0, 0]);
  const part = frameAt(0.5625);                         // half of the fifth section left: dimmer, not gone
  assert.ok(part[4][1] > 0 && part[4][1] < part[3][1]);
  assert.deepEqual(frameAt(3), frameAt(1));             // a timer moved later than its whole length is full
});
test('it flashes red once a second', () => {
  assert.deepEqual([0, 1000, 2000].map((ms) => flashAt(ms)[0]), [[255, 0, 0], dark, [255, 0, 0]]);
});
test('the timer that goes off first is shown, a ringing one until it is over', () => {
  const a = { id: 'a', key: 'a', when: 1000, total: 1 }, b = { id: 'b', key: 'b', when: 90_000, total: 1 };
  assert.equal(pick([b, a], 0), a);
  assert.equal(pick([b, a], 1000 + RING_MS - 1), a);
  assert.equal(pick([b, a], 1000 + RING_MS), b);
  assert.equal(pick([a], 1000 + RING_MS), null);
});
test('a timer runs from when it was set to its moment, a moved one being another', () => {
  const r = { id: 'x', due: '2027-01-01T19:10:05', scheduled_at: '2027-01-01T19:10:05', created: '2027-01-01T19:02:05' };
  assert.equal(toTimer(r).total, 480_000);
  assert.notEqual(toTimer({ ...r, scheduled_at: '2027-01-01T19:12:05' }).key, toTimer(r).key);
  assert.equal(toTimer({ ...r, due: null, scheduled_at: null }), null);
});

test('section packets are the lamp\'s own format, one per colour', () => {
  assert.equal(packet(0xaa, 5, 0x15), STATUS.op.command[0]);
  const p = colorPackets([[255, 0, 0], [255, 0, 0], ...Array(6).fill(dark)]).map(hex);
  assert.equal(p.length, 2);
  assert.ok(p[0].startsWith('33051501ff0000000000000003'));
  assert.ok(p[1].startsWith('330515010000000000000000fc'));
  assert.ok(p.every((h) => Buffer.from(h, 'hex').reduce((x, v) => x ^ v, 0) === 0 && h.length === 40));
});
test('a status read gives the eight sections, and only a real difference is one', () => {
  assert.deepEqual(BEFORE.sections, Array(8).fill([100, 0, 0, 255]));
  assert.equal(BEFORE.on, false);
  assert.equal(difference(BEFORE, parseStatus(STATUS)), null);
  assert.match(difference(BEFORE, { ...BEFORE, on: true }), /on true, was false/);
  assert.match(difference(BEFORE, { ...BEFORE, sections: Array(8).fill([100, 255, 0, 0]) }), /section/);
  assert.throws(() => parseStatus({ state: STATUS.state }), /no sections/);
});
test('turning the lamp off or colouring it is him taking it; another lamp, or its own start, is not', () => {
  const lamp = new GoveeLamp('floor_lamp');
  lamp.target = { device: 'me', topic: '' };
  const hear = (o) => lamp.hear(JSON.stringify(o));
  hear({ device: 'me', cmd: 'status', state: { onOff: 0 } });
  hear({ device: 'other', cmd: 'colorwc' });
  hear({ device: 'me', cmd: 'status', state: { onOff: 1 } });
  assert.equal(lamp.taken, false);
  hear({ device: 'me', cmd: 'status', state: { onOff: 0 } });
  assert.equal(lamp.taken, true);
  lamp.taken = false;
  hear({ device: 'me', cmd: 'colorwc' });
  assert.equal(lamp.taken, true);
});

test('a lamp as a timer leaves it is told from one he has set since', () => {
  for (const f of [frameAt(1), frameAt(0.3), flashAt(0), flashAt(1000)]) assert.ok(showsTimer({ ...LEFT, sections: f.map((c) => [100, ...c]) }));
  assert.ok(!showsTimer({ ...LEFT, on: false }));
  assert.ok(!showsTimer({ ...LEFT, kelvin: 3000 }));
  assert.ok(!showsTimer({ ...LEFT, mode: [4] }));
  assert.ok(!showsTimer({ ...BEFORE, on: true }));
});

// --- who drives it ---
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function world(timers, row = {}) {
  const w = { timers, row: { holder: null, before: null, yielded: null, ageMs: Infinity, ...row }, did: [], frames: [] };
  w.store = (me) => ({
    timers: async () => w.timers,
    state: async () => ({ ...w.row }),
    take: async () => { if (w.row.holder && w.row.holder !== me && w.row.ageMs < STALE_MS) return false; w.row.holder = me; w.row.ageMs = 0; return true; },
    save: async (f) => { if (w.row.holder === me) Object.assign(w.row, f); },
  });
  w.lamp = { taken: false, open: async () => { w.did.push('open'); }, close: () => { w.did.push('close'); },
    status: async () => { w.did.push('status'); return w.now ?? BEFORE; }, start: async (f) => { w.did.push('start'); w.frames.push(f); },
    paint: async (f) => { w.frames.push(f); }, restore: async (b) => { w.did.push('restore'); w.restored = b; } };
  return w;
}
const timer = (ms, id = 'a') => ({ id, key: `${id}@${ms}`, when: Date.now() + ms, total: 8000 });
async function quiet(t, fn) { const errors = []; t.mock.method(console, 'error', (m) => errors.push(m)); t.mock.method(console, 'log', () => {}); await fn(errors); return errors; }

test('a timer lights the lamp, and a cancelled one puts it back at once', async (t) => {
  const w = world([timer(5000)]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  const errors = await quiet(t, async () => {
    await e.reload(); e.run(); await wait(50);
    assert.deepEqual(w.did, ['open', 'status', 'start']);
    assert.deepEqual(w.row.before, BEFORE);             // kept in the row, for whoever finishes
    w.timers = []; await e.reload(); await wait(50);
  });
  assert.deepEqual(w.did.slice(3), ['restore', 'close']);
  assert.equal(w.restored, BEFORE);
  assert.deepEqual([w.row.holder, w.row.before], [null, null]);
  assert.deepEqual(errors, []);
});
test('it flashes at the moment until the hub ends the timer', async (t) => {
  const w = world([timer(300)]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  await quiet(t, async () => {
    await e.reload(); e.run(); await wait(1500);
    assert.deepEqual(w.frames.slice(-2).map((f) => f[0]), [[255, 0, 0], dark]);
    assert.ok(!w.did.includes('restore'));
    w.timers = []; await e.reload(); await wait(50);
  });
  assert.equal(w.did.at(-2), 'restore');
});
test('a lamp slow to answer still flashes every second, and is put back only once it has answered', async (t) => {
  const w = world([timer(300)]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  let open = 0;
  w.lamp.paint = async (f) => { w.frames.push(f); open++; await wait(2000); open--; };
  w.lamp.restore = async () => { w.did.push('restore'); assert.equal(open, 0); };
  await quiet(t, async () => {
    await e.reload(); e.run(); await wait(3500);
    assert.deepEqual(w.frames.slice(-4).map((f) => f[0][0]), [255, 0, 255, 0]);
    w.timers = []; await e.reload(); await wait(2200);
  });
  assert.equal(w.did.at(-2), 'restore');
});
test('a timer cancelled unheard does not flash: the moment is checked first', async (t) => {
  const w = world([timer(200)]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  await quiet(t, async () => { await e.reload(); e.run(); await wait(50); w.timers = []; await wait(300); });
  assert.ok(!w.frames.some((f) => JSON.stringify(f) === JSON.stringify(flashAt(0))));
  assert.equal(w.did.at(-2), 'restore');
});
test('when he changes the lamp it is his: not painted, not put back, by this machine or another', async (t) => {
  const w = world([timer(5000)]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly'), pi = new TimerLamp(w.store('pi'), w.lamp, 'pi');
  await quiet(t, async () => {
    await e.reload(); e.run(); await wait(50);
    w.lamp.taken = true; await wait(2100);
    await pi.reload(); assert.ok(await pi.step() > 1000);
  });
  assert.deepEqual(w.did, ['open', 'status', 'start', 'close']);
  assert.deepEqual([w.row.holder, w.row.before, w.row.yielded], [null, null, w.timers[0].key]);
});
test('a fallback waits its turn, leaves a live holder alone, and says when it steps in', async (t) => {
  const w = world([timer(5000)]), pi = new TimerLamp(w.store('pi'), w.lamp, 'pi', 100);
  const errors = await quiet(t, async () => {
    await pi.reload();
    assert.ok(await pi.step() <= 100);                  // its turn has not come
    await wait(120);
    w.row = { ...w.row, holder: 'fly', ageMs: 5000 };
    assert.equal(await pi.step(), STALE_MS - 5000 + 100);
    assert.deepEqual(w.did, []);
    w.row.ageMs = STALE_MS; w.row.before = BEFORE;      // Fly died with the lamp lit
    await pi.reload(); pi.run(); await wait(50);
    assert.deepEqual(w.did, ['open', 'start']);         // the lamp's own state is the timer's now: not read
    w.timers = []; await pi.reload(); await wait(50);
  });
  assert.deepEqual(w.restored, BEFORE);
  assert.match(errors[0], /nobody ahead of pi/);
});
test('a machine back after its timer ended still puts the lamp back', async (t) => {
  const w = world([], { holder: 'fly', before: BEFORE, ageMs: 3000 }), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  w.now = LEFT;
  await quiet(t, () => e.step());
  assert.deepEqual(w.did, ['open', 'status', 'restore', 'close']);
  assert.equal(w.row.before, null);
});
test('a lamp that does not answer is reported and left for the next machine, which still has its earlier state', async (t) => {
  const w = world([timer(5000)]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  w.lamp.start = async () => { throw new Error('the lamp did not answer turn within 3s'); };
  const errors = await quiet(t, async () => { await e.reload(); await e.step(); assert.ok(await e.step() > 1000); });
  assert.match(errors[0], /timer a on fly: the lamp did not answer/);
  assert.deepEqual([w.row.holder, w.row.before], [null, BEFORE]);
});
test('a lamp that stopped answering is put back when it answers again, and its state is never lost', async (t) => {
  const w = world([], { before: BEFORE }), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  w.now = LEFT;
  const restore = w.lamp.restore;
  w.lamp.restore = async () => { throw new Error('the lamp did not answer'); };
  const errors = await quiet(t, async () => {
    await e.step();
    assert.deepEqual([w.row.holder, w.row.before], [null, BEFORE]);
    const later = await e.step();
    assert.ok(later > 20_000 && later <= 30_000);       // not hammered
    e.retryAt = 1; await e.step();                       // still not: tried, and not reported twice
    w.lamp.restore = restore;
    e.retryAt = 1; await e.step();
  });
  assert.equal(errors.length, 1);
  assert.deepEqual([w.restored, w.row.before], [BEFORE, null]);
});
test('a lamp he has changed since is not put back', async (t) => {
  const w = world([], { before: BEFORE }), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  await quiet(t, () => e.step());                        // it reads off, which a timer never leaves it
  assert.deepEqual(w.did, ['open', 'status', 'close']);
  assert.equal(w.row.before, null);
});
test('a lamp that never answers has three changes waiting on it, never a pile', async (t) => {
  const w = world([timer(200)]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  let most = 0, open = 0;
  w.lamp.paint = () => { most = Math.max(most, ++open); return new Promise(() => {}); };
  await quiet(t, async () => { await e.reload(); e.run(); await wait(5500); });
  assert.equal(most, 3);
});
test('two timers: the second is shown once the first is over', async (t) => {
  const w = world([timer(2000, 'a'), timer(7000, 'b')]), e = new TimerLamp(w.store('fly'), w.lamp, 'fly');
  await quiet(t, async () => {
    await e.reload(); e.run(); await wait(50);
    w.timers = [w.timers[1]]; await e.reload(); await wait(50);
  });
  assert.ok(!w.did.includes('restore'));
  const lit = (f) => f.filter((c) => c[0] + c[1] > 0).length;
  assert.ok(lit(w.frames.at(-1)) > lit(w.frames[0]));
});
test.after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100));
