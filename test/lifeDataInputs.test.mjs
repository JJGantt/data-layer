// What the life-data tools refuse before anything is written, and that a database error is thrown
// rather than read as "nothing there" or "done".
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { strict } from '../dist/client.js';
import { normalizeOccurredAt } from '../dist/nutrition.js';
import { logWeight, setHeight, setTargetOverride, updateWeight } from '../dist/health.js';
import { getDaySets } from '../dist/workouts.js';

const invalid = { name: 'ValidationError' };

describe('strict: a client whose queries throw on an error answer', () => {
  // A builder like postgrest-js's: awaiting it yields { data, error } unless throwOnError() was called.
  const builder = (answer) => {
    const b = { throws: false, throwOnError() { b.throws = true; return b; }, eq() { return b; }, select() { return b; },
      then(res, rej) { return (b.throws && answer.error ? Promise.reject(new Error(answer.error.message)) : Promise.resolve(answer)).then(res, rej); } };
    return b;
  };
  const client = (answer) => ({ from: () => ({ select: () => builder(answer), insert: () => builder(answer), update: () => builder(answer),
    upsert: () => builder(answer), delete: () => builder(answer) }), rpc: () => builder(answer), other: 7 });

  test('every verb throws the database error, through any chain', async () => {
    const c = strict(client({ data: null, error: { message: 'boom' } }));
    for (const verb of ['select', 'insert', 'update', 'upsert', 'delete']) {
      await assert.rejects(async () => { await c.from('t')[verb]({}).eq('id', 1).select(); }, /boom/, verb);
    }
    await assert.rejects(async () => { await c.rpc('f'); }, /boom/);
  });
  test('an answer without an error comes back unchanged, and other members pass through', async () => {
    const c = strict(client({ data: [1], error: null }));
    assert.deepEqual(await c.from('t').select('*').eq('a', 1), { data: [1], error: null });
    assert.equal(c.other, 7);
  });
});

describe('normalizeOccurredAt', () => {
  test('a local reading is stored as given; a bare day lands at noon; a space stands for the T', () => {
    assert.equal(normalizeOccurredAt('2026-12-27T19:30'), '2026-12-27T19:30');
    assert.equal(normalizeOccurredAt('2026-12-27'), '2026-12-27T12:00:00');
    assert.equal(normalizeOccurredAt('2026-12-27 19:30'), '2026-12-27T19:30');
    assert.equal(normalizeOccurredAt('2026-08-17T10:50:00-04:00'), '2026-08-17T10:50:00-04:00');
  });
  test('anything that is not a real date and time is refused', () => {
    for (const bad of ['7:30pm', 'yesterday', '2026-02-30T10:00', '2026-12-27T25:00', '12/27/2026']) {
      assert.throws(() => normalizeOccurredAt(bad), invalid, bad);
    }
  });
});

describe('weights, height and the calorie override refuse bad input before writing', () => {
  test('a weight must be a positive number on a real YYYY-MM-DD day', async () => {
    for (const w of [0, -5, NaN, '180', undefined]) await assert.rejects(() => logWeight(w), invalid, String(w));
    for (const d of ['12/26/2026', 'tomorrow', '2026-02-30']) await assert.rejects(() => logWeight(180, d), invalid, d);
    await assert.rejects(() => updateWeight(1, { date: 'soon' }), invalid);
    await assert.rejects(() => updateWeight(1, {}), invalid);
  });
  test('height and a calorie override must be positive numbers', async () => {
    for (const v of [0, undefined, 'tall']) await assert.rejects(() => setHeight(v), invalid, String(v));
    for (const v of [0, undefined, NaN]) await assert.rejects(() => setTargetOverride(v), invalid, String(v));
  });
});

test('get_workout refuses a date it cannot read instead of answering with today', async () => {
  await assert.rejects(() => getDaySets('yesterday'), invalid);
  await assert.rejects(() => getDaySets('2026-12-26T00:00:00'), invalid);
});

// ── Reads past the server's 1000-row cap, cart quantities ──

const { setsForDays } = await import('../dist/workouts.js');
const { wholeQty } = await import('../dist/shopping.js');

const capped = (all, cap) => { const f = async (from, to) => { f.calls++; return { data: all.slice(from, Math.min(to + 1, from + cap)) }; }; f.calls = 0; return f; };
const threeADay = (days) => Array.from({ length: days * 3 }, (_, i) => ({
  occurred_at: `${new Date(Date.UTC(2026, 11, 27) - Math.floor(i / 3) * 86400_000).toISOString().slice(0, 10)}T10:0${i % 3}:00` }));

test('workout days are read past the server row cap', async () => {
  const rows = await setsForDays(100, capped(threeADay(150), 40), 1000);
  const days = new Map();
  for (const r of rows) days.set(r.occurred_at.slice(0, 10), (days.get(r.occurred_at.slice(0, 10)) || 0) + 1);
  assert.ok(days.size >= 100);
  assert.ok([...days.values()].slice(0, 100).every((n) => n === 3), 'each of the days asked for is whole');
});

test('it stops at the end of the sets, and reads no further than the days asked for', async () => {
  assert.equal((await setsForDays(500, capped(threeADay(10), 1000))).length, 30);
  const page = capped(threeADay(1000), 1000);
  await setsForDays(10, page);
  assert.equal(page.calls, 1);
});

test('a cart quantity is a whole number of 1 or more, never guessed', () => {
  assert.equal(wholeQty(2, 'milk'), 2);
  assert.equal(wholeQty('3', 'milk'), 3);
  for (const bad of [0, -1, 1.5, 'two', undefined, null]) assert.throws(() => wholeQty(bad, 'milk'), { name: 'ValidationError' }, String(bad));
});
