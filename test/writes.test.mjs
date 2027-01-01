// The multi-step writes behind the tools, run whole against an in-memory REST server: what is stored, and
// that a write refused part way leaves what was there before.
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRest } from './fakeRest.mjs';

const db = await fakeRest({ walmart_cart: 'item_id', walmart_orders: 'order_number', surf_alarms: 'day' });
const { getClient } = await import('../dist/client.js');
assert.match(getClient().supabaseUrl, /^http:\/\/127\.0\.0\.1/, 'never the live project');
const { logSets, listWorkoutDays, setWatcher, clearWatcher, getWatcher } = await import('../dist/workouts.js');
const { setListParent } = await import('../dist/lists.js');
const { saveRecipe } = await import('../dist/recipes.js');
const { setCart, recordOrder } = await import('../dist/shopping.js');
const { resolveListItemId } = await import('../dist/lists.js');
const { retryDeadLetter, liveDeps } = await import('../dist/desk.js');
const { setSurfAlarm } = await import('../dist/surf.js');
const { claim, sweepMissed, taker } = await import('../dist/realtime.js');
after(() => db.close());
beforeEach(() => { db.tables = {}; db.log = []; db.refuse = null; });
const invalid = { name: 'ValidationError' };
const said = async (f) => { const { error, log } = console, out = []; console.error = (...a) => out.push(a.join(' ')); console.log = () => {};
  try { return [await f(), out]; } finally { console.error = error; console.log = log; } };

describe('log_set', () => {
  beforeEach(() => {
    db.tables.exercises_catalog = db.tables.exercise_catalog = [{ id: 7, name: 'Shrug' }, { id: 8, name: 'Row' }];
    db.tables.sets = [{ id: 'old', exercise_id: 7, weight_lbs: 90, reps: 10, occurred_at: '2026-12-01T10:00:00' }];
  });
  test('with no weight, takes the last weight he used for it', async () => {
    const rows = await logSets([{ exercise_id: 7, reps: 15 }]);
    assert.equal(rows[0].weight_lbs, 90);
  });
  test('a weight given earlier in the same call is the last weight', async () => {
    const rows = await logSets([{ exercise_id: 7, reps: 5, weight_lbs: 100 }, { exercise_id: 7, reps: 5 }]);
    assert.deepEqual(rows.map((r) => r.weight_lbs), [100, 100]);
  });
  test('one bad set stores none of them', async () => {
    for (const bad of [{ exercise_id: 99, reps: 5, weight_lbs: 1 }, { exercise_id: 7, reps: 0, weight_lbs: 1 }, { exercise_id: 7, reps: 5, weight_lbs: -1 }, { exercise_id: 8, reps: 5 }]) {
      await assert.rejects(logSets([{ exercise_id: 7, reps: 5, weight_lbs: 100 }, bad]), invalid, JSON.stringify(bad));
    }
    assert.equal(db.tables.sets.length, 1);
  });
  test('a refused insert is an error, never "logged"', async () => {
    db.refuse = (m, t) => (m === 'POST' && t === 'sets' ? 'down' : null);
    await assert.rejects(logSets([{ exercise_id: 7, reps: 5 }]), /down/);
  });
});

test('list_workouts reaches days past the first 1000 sets', async () => {
  db.tables.sets = Array.from({ length: 1500 }, (_, i) => ({ id: i, exercise: 'Row',
    occurred_at: `${new Date(Date.UTC(2026, 11, 27) - Math.floor(i / 10) * 86400_000).toISOString().slice(0, 10)}T10:00:00` }));
  const days = await listWorkoutDays(140);
  assert.equal(days.length, 140);
  assert.ok(days.every((d) => d.setCount === 10));
});

describe('the rep watcher', () => {
  beforeEach(() => {
    db.tables.exercise_catalog = [{ id: 7, name: 'Shrug' }];
    db.tables.set_watcher = [{ id: 1, exercise: 'Row', exercise_id: 8, weight_lbs: 50, armed_at: '2026-12-01T10:00:00Z', last_set_at: '2026-12-01T10:05:00Z' }];
  });
  test('is armed afresh, and cleared whole', async () => {
    const w = await setWatcher(7, 90);
    assert.deepEqual([w.exercise, w.exercise_id, w.weight_lbs, w.last_set_at], ['Shrug', 7, 90, null]);
    await clearWatcher();
    const { id, ...rest } = db.tables.set_watcher[0];
    assert.ok(Object.values(rest).every((v) => v === null), JSON.stringify(rest));
  });
  test('a refused read or write is an error, never a watcher that looks set', async () => {
    db.refuse = (m, t) => (t === 'set_watcher' ? 'down' : null);
    await assert.rejects(setWatcher(7, 90), /down/);
    await assert.rejects(clearWatcher(), /down/);
    await assert.rejects(getWatcher(), /down/);
  });
});

describe('save_recipe', () => {
  const ing = (food) => ({ food, amount: 1, unit: 'cup', protein_g: 1, carbs_g: 2, fat_g: 3 });
  test('saving again replaces the ingredients', async () => {
    await saveRecipe({ name: 'Oats', ingredients: [ing('oats'), ing('milk')], tags: ['breakfast'] });
    const r = await saveRecipe({ name: 'oats', ingredients: [ing('oats')] });
    assert.equal(r.action, 'Updated');
    assert.deepEqual(db.tables.recipe_ingredients.map((g) => g.food), ['oats']);
    assert.equal(db.tables.recipe_tags.length, 0);
    assert.equal(db.tables.recipes.length, 1);
  });
  test('when the new ingredients are refused, the old recipe is back whole, totals included', async () => {
    await saveRecipe({ name: 'Oats', ingredients: [ing('oats'), ing('milk')], tags: ['breakfast'], steps: ['stir'] });
    const before = structuredClone(db.tables);
    let refused = 0;
    db.refuse = (m, t) => (m === 'POST' && t === 'recipe_ingredients' && !refused++ ? 'down' : null);
    await assert.rejects(saveRecipe({ name: 'Oats', ingredients: [ing('rye')], tags: ['new'] }), /down/);
    assert.deepEqual(db.tables, before);
  });
  test('when an old part will not delete, the recipe keeps its old totals and every old part', async () => {
    await saveRecipe({ name: 'Oats', ingredients: [ing('oats'), ing('milk')], tags: ['breakfast'], steps: ['stir'] });
    const before = structuredClone(db.tables);
    db.refuse = (m, t) => (m === 'DELETE' && t === 'recipe_steps' ? 'down' : null);
    await assert.rejects(saveRecipe({ name: 'Oats', ingredients: [ing('rye')], tags: ['new'] }), /down/);
    assert.deepEqual(db.tables, before);
  });
  test('a new recipe whose ingredients are refused leaves nothing behind', async () => {
    db.refuse = (m, t) => (m === 'POST' && t === 'recipe_ingredients' ? 'down' : null);
    await assert.rejects(saveRecipe({ name: 'Oats', ingredients: [ing('oats')], tags: ['breakfast'] }), /down/);
    assert.equal(db.tables.recipes.length, 0);
    assert.equal(db.tables.recipe_tags.length, 0);
  });
});

describe('the Walmart cart', () => {
  beforeEach(() => { db.tables.walmart_cart_state = [{ id: true }]; db.tables.walmart_cart = [{ item_id: '1', name: 'milk', qty: 1 }, { item_id: '2', name: 'eggs', qty: 1 }]; });
  test('a recorded cart replaces the old one', async () => {
    await setCart([{ item_id: '2', name: 'eggs', qty: 3 }, { item_id: '3', name: 'tofu', qty: 1 }]);
    assert.deepEqual(db.tables.walmart_cart.map((r) => [r.item_id, r.qty]), [['2', 3], ['3', 1]]);
    assert.equal(db.tables.walmart_cart_state[0].unit_count, 4);
  });
  test('refused lines leave the old cart in place', async () => {
    db.refuse = (m, t) => (m === 'POST' && t === 'walmart_cart' ? 'down' : null);
    await assert.rejects(setCart([{ item_id: '3', name: 'tofu', qty: 1 }]), /down/);
    assert.deepEqual(db.tables.walmart_cart.map((r) => r.item_id), ['1', '2']);
    await assert.rejects(setCart([{ item_id: '3', name: 'tofu', qty: 0 }]), invalid);
  });
  test('an order empties the cart once; the same mail again changes nothing', async () => {
    assert.deepEqual(await recordOrder({ order_number: '#100' }), { recorded: true, cleared: true });
    assert.equal(db.tables.walmart_cart.length, 0);
    db.tables.walmart_cart = [{ item_id: '9', name: 'next shop', qty: 1 }];
    assert.deepEqual(await recordOrder({ order_number: '100' }), { recorded: false, cleared: false });
    assert.equal(db.tables.walmart_cart.length, 1);
  });
  test('an order dates the listed products that were in the cart, and no others', async () => {
    db.tables.pantry_items = [
      { id: 1, retailer: 'walmart', item_id: '1', last_bought: null, retired_at: null },
      { id: 2, retailer: 'walmart', item_id: '2', last_bought: '2026-12-30', retired_at: null },
      { id: 3, retailer: 'walmart', item_id: '3', last_bought: '2026-10-01', retired_at: null },
      { id: 4, retailer: 'walmart', item_id: '1', last_bought: null, retired_at: '2026-11-01T00:00:00Z' },
      { id: 5, retailer: 'amazon', item_id: '1', last_bought: null, retired_at: null },
    ];
    await recordOrder({ order_number: '100', order_date: '2026-12-17' });
    assert.deepEqual(db.tables.pantry_items.map((r) => r.last_bought), ['2026-12-17', '2026-12-30', '2026-10-01', null, null]);
  });
  test('an order whose cart could not be emptied is finished by the next delivery of the mail', async () => {
    db.refuse = (m, t) => (m === 'DELETE' && t === 'walmart_cart' ? 'down' : null);
    await assert.rejects(recordOrder({ order_number: '100' }), /down/);
    db.refuse = null;
    assert.deepEqual(await recordOrder({ order_number: '100' }), { recorded: false, cleared: true });
    assert.equal(db.tables.walmart_cart.length, 0);
    assert.equal(db.tables.walmart_orders[0].cart_cleared, true);
  });
});

test('a list item id prefix names one item or is refused, and never picks between two', async () => {
  db.tables.list_items = ['abc1', 'abc2', 'xyz'].map((id) => ({ id, list_id: 'l_todo', deleted: false, completed_at: null }));
  assert.equal(await resolveListItemId(null, 'xy'), 'xyz');
  assert.equal(await resolveListItemId(null, 'abc1'), 'abc1');
  assert.equal(await resolveListItemId(null, 'nope'), null);
  await assert.rejects(resolveListItemId(null, 'abc'), invalid);
});

describe('saved commands (dead letters)', () => {
  const letter = (more = {}) => ({ id: 'd1', kind: 'end_session', machine: 'mac', payload: { session: 's-gone' }, retried: null, ...more });
  test('one already retried is not sent again', async () => {
    db.tables.desk_dead_letters = [letter({ retried: '2026-12-27T00:00:00Z' })];
    assert.deepEqual(await retryDeadLetter('d1'), { ok: false, error: 'already retried' });
    assert.ok(!db.log.includes('POST desk_commands'));
  });
  test('one nothing took is left saved, to be retried again', async () => {
    db.tables.desk_dead_letters = [letter()];
    const [r] = await said(() => retryDeadLetter('d1'));
    assert.equal(r.ok, false);
    assert.equal(db.tables.desk_dead_letters[0].retried, null);
  });
});

describe('claiming a row', () => {
  test('two machines claiming one row: exactly one wins', async () => {
    db.tables.tv_commands = [{ id: 'r', claimed_by: null }];
    const [won] = await said(() => Promise.all([claim('tv_commands', { id: 'r' }), claim('tv_commands', { id: 'r' })]));
    assert.equal(won.filter(Boolean).length, 1);
  });
  test('a row nobody claimed is reported once, and a claimed or fresh one is not', async () => {
    const now = Date.now(), at = (s) => new Date(now - s * 1000).toISOString();
    db.tables.tv_commands = [{ id: 'lost', claimed_by: null, created_at: at(120) }, { id: 'taken', claimed_by: 'pi', created_at: at(120) }, { id: 'fresh', claimed_by: null, created_at: at(5) }];
    const [n, out] = await said(() => sweepMissed('tv_commands', now));
    assert.equal(n, 1);
    assert.match(out.join('\n'), /lost .*never claimed/);
    assert.equal((await said(() => sweepMissed('tv_commands', now)))[0], 0);
  });
});

describe('the primary and its fallback', () => {
  const row = { id: 'r', op: 'power' };
  beforeEach(() => { db.tables.tv_commands = [{ ...row, claimed_by: null }]; });
  test('with the primary up, only it acts, and nothing is reported', async () => {
    const acted = [];
    const [, out] = await said(() => Promise.all([
      taker('tv_commands', async () => { acted.push('fallback'); }, 100)(row), taker('tv_commands', async () => { acted.push('primary'); })(row)]));
    assert.deepEqual(acted, ['primary']);
    assert.deepEqual(out, []);
  });
  test('with the primary down, the fallback acts and reports it', async () => {
    const acted = [];
    const [, out] = await said(() => taker('tv_commands', async () => { acted.push('fallback'); }, 20)(row));
    assert.deepEqual(acted, ['fallback']);
    assert.match(out.join(), /the primary is not/);
  });
  test('a row this machine cannot answer is left unclaimed', async () => {
    await taker('tv_commands', async () => assert.fail('acted'), 0, () => false)(row);
    assert.equal(db.tables.tv_commands[0].claimed_by, null);
  });
});

describe('taking a command back before it is sent elsewhere', () => {
  const { cancel } = liveDeps();
  test('one still pending is cancelled, and cannot be claimed after', async () => {
    db.tables.desk_commands = [{ id: 'c', status: 'pending' }];
    assert.deepEqual(await cancel('c', 'the Mac is asleep'), { cancelled: true });
    assert.equal(db.tables.desk_commands[0].status, 'error');
  });
  test('one its machine already took is left with it', async () => {
    db.tables.desk_commands = [{ id: 'c', status: 'claimed', detail: 'started' }];
    assert.deepEqual(await cancel('c', 'slow'), { cancelled: false, status: 'claimed', detail: 'started' });
  });
  test('when it cannot be told, it throws rather than let two machines run it', async () => {
    db.tables.desk_commands = [{ id: 'c', status: 'pending' }];
    db.refuse = (m) => (m === 'PATCH' ? 'down' : null);
    await assert.rejects(said(() => cancel('c', 'x')), /down/);
  });
});

describe('set_surf_alarm', () => {
  const day = '2027-01-05', rules = [{ hours: [7, 8], wake: '06:00' }];
  // The hub decides as soon as it hears the write.
  const hub = () => { db.refuse = (m, t) => { if (m === 'GET' && t === 'surf_alarms') for (const r of db.tables[t] || []) Object.assign(r, { decided: true, updated: '9999' }); return null; }; };
  test('setting it stores the rules; turning it off keeps the row, disengaged', async () => {
    hub();
    await setSurfAlarm(day, rules, true);
    assert.equal(db.tables.surf_alarms.length, 1);
    assert.equal(db.tables.surf_alarms[0].rules[0].wake, '06:00');
    await setSurfAlarm(day, undefined, false);
    assert.equal(db.tables.surf_alarms[0].engaged, false);
  });
  test('set again after its alarm was deleted, the deleted alarm is forgotten so a new one is made', async () => {
    db.tables.surf_alarms = [{ day, engaged: false, rules, state: { item: { id: 'i1' }, other: 1 } }];
    db.tables.list_items = [{ id: 'i1', deleted: true, completed_at: null }];
    hub();
    await setSurfAlarm(day, rules, true);
    assert.deepEqual(db.tables.surf_alarms[0].state, { other: 1 });
  });
  test('a bad day or rule changes nothing', async () => {
    await assert.rejects(setSurfAlarm('2027-02-30', rules, true));
    await assert.rejects(setSurfAlarm(day, [{ hours: [7], wake: '25:00' }], true));
    assert.equal((db.tables.surf_alarms || []).length, 0);
  });
});

describe('move_list', () => {
  beforeEach(() => { db.tables.lists = [{ id: 'l_a', name: 'A', parent_id: null }, { id: 'l_b', name: 'B', parent_id: 'l_a' }]; });
  test('the move the database refuses is the caller\'s to correct; any other failure is ours', async () => {
    db.refuse = (m) => (m === 'PATCH' ? { message: 'a list cannot be nested inside itself', code: 'P0001' } : null);
    await assert.rejects(setListParent('l_a', 'l_b'), { name: 'ValidationError', message: /nested inside itself/ });
    db.refuse = (m) => (m === 'PATCH' ? 'down' : null);
    await assert.rejects(setListParent('l_a', 'l_b'), (e) => e.name !== 'ValidationError' && /down/.test(e.message));
  });
});
