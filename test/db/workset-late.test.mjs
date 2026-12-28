// Which exercise a watch set is logged as (migrations 00408, 00418): the one armed when the set happened,
// however long its report took to arrive.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

// Two exercises of the test's own, and a watcher that is off.
const world = (fn) => withRollback(async (c) => {
  const ids = {};
  for (const name of ['Late Press', 'Late Row']) {
    ids[name] = (await c.query('insert into exercise_catalog (name, categories) values ($1, $2) returning id', [name, ['push']])).rows[0].id;
  }
  const arm = (name, weight, min) => c.query(
    'update set_watcher set exercise = $1, exercise_id = $2, weight_lbs = $3, armed_at = $4, last_set_at = null where id = 1',
    [name, ids[name], weight, ago(min)]);
  const clear = () => c.query(
    'update set_watcher set exercise = null, weight_lbs = null, armed_at = null, last_set_at = null where id = 1');
  const report = async (reps, min, extra = {}) => (await c.query(
    'insert into workset_reports (reps, occurred_at, corrected_reps, deleted) values ($1, $2, $3, $4) returning id',
    [reps, ago(min), extra.corrected ?? null, extra.deleted ?? false])).rows[0].id;
  const logged = async (id) => (await c.query(
    'select s.exercise, s.weight_lbs, s.reps from workset_reports r join sets s on s.id = r.set_id where r.id = $1', [id])).rows[0] ?? null;
  const watcher = async () => (await c.query('select * from set_watcher where id = 1')).rows[0];
  await clear();
  return fn({ c, arm, clear, report, logged, watcher });
});

describe('a watch set is logged as what was armed when it happened', () => {
  test('a set reported at once, and one with nothing armed', () => world(async (w) => {
    assert.equal(await w.logged(await w.report(8, 0)), null);
    await w.arm('Late Press', 80, 1);
    assert.deepEqual(await w.logged(await w.report(9, 0)), { exercise: 'Late Press', weight_lbs: 80, reps: 9 });
    assert.ok((await w.watcher()).last_set_at, 'the set keeps the watcher armed');
  }));

  test('sets that arrive long after the arming lapsed, each keeping it alive for the next', () => world(async (w) => {
    await w.arm('Late Press', 80, 60);
    for (const min of [55, 47, 39]) assert.ok(await w.logged(await w.report(10, min)), `the set ${min} minutes ago`);
    // Twenty minutes after the last one: the arming had lapsed by then.
    assert.equal(await w.logged(await w.report(10, 19)), null);
  }));

  test('sets kept offline are all logged whichever order they arrive in', () => world(async (w) => {
    await w.arm('Late Press', 80, 60);
    const ids = [];
    for (const min of [31, 39, 47]) ids.push(await w.report(10, min));   // newest first; each needs the one before it
    const lapsed = await w.report(6, 10);
    for (const id of ids) assert.equal(await w.logged(id), null);
    ids.push(await w.report(10, 55));   // the first one reaches the arming, and lets the rest in
    for (const id of ids) assert.equal((await w.logged(id)).exercise, 'Late Press');
    assert.equal(await w.logged(lapsed), null, 'twenty minutes after the last set is still too late');
    const n = (await w.c.query("select count(*)::int n from sets where exercise = 'Late Press'")).rows[0].n;
    assert.equal(n, 4, 'each logged once');
  }));

  test('a waiting set is not logged as another exercise, nor one removed while it waited', () => world(async (w) => {
    await w.arm('Late Press', 80, 60);
    await w.arm('Late Row', 100, 30);
    const press = await w.report(8, 40), gone = await w.report(9, 39);
    await w.c.query('update workset_reports set deleted = true where id = $1', [gone]);
    assert.equal((await w.logged(await w.report(12, 25))).exercise, 'Late Row');
    assert.equal(await w.logged(press), null);
    await w.report(8, 55); await w.report(8, 47);
    assert.equal((await w.logged(press)).exercise, 'Late Press');
    assert.equal(await w.logged(gone), null);
  }));

  test('a logged set he deletes is not logged again by the next report', () => world(async (w) => {
    await w.arm('Late Press', 80, 9);
    const id = await w.report(8, 7);
    await w.c.query('delete from sets where id = (select set_id from workset_reports where id = $1)', [id]);
    assert.ok(await w.logged(await w.report(8, 3)));
    assert.equal(await w.logged(id), null);
  }));

  test('a set from before another exercise was armed is logged as its own', () => world(async (w) => {
    await w.arm('Late Press', 80, 30);
    await w.arm('Late Row', 100, 5);
    const row = await w.report(12, 3);
    const press = await w.report(8, 25);
    assert.equal((await w.logged(press)).exercise, 'Late Press');
    assert.equal((await w.logged(row)).exercise, 'Late Row');
    // The older set moved nothing on the exercise armed now.
    assert.ok(Date.now() - new Date((await w.watcher()).last_set_at) < 4 * 60_000);
  }));

  test('a set from before the watcher was cleared is logged; one after is not', () => world(async (w) => {
    await w.arm('Late Press', 80, 5);
    await w.clear();
    assert.ok(await w.logged(await w.report(8, 4)));
    await w.c.query("update set_watcher_armings set ended_at = now() - interval '2 minutes' where exercise = 'Late Press'");
    assert.equal(await w.logged(await w.report(9, 1)), null);
  }));

  test('a set done before anything was armed is never logged', () => world(async (w) => {
    await w.arm('Late Press', 80, 5);
    assert.equal(await w.logged(await w.report(8, 6)), null);
  }));

  test('sets arriving out of order never move the watcher back', () => world(async (w) => {
    await w.arm('Late Press', 80, 9);
    await w.report(8, 1);
    const at = (await w.watcher()).last_set_at;
    await w.report(8, 7);
    assert.deepEqual((await w.watcher()).last_set_at, at);
  }));

  test('a report edited before it was sent is logged as edited, and a removed one not at all', () => world(async (w) => {
    await w.arm('Late Press', 80, 5);
    assert.equal((await w.logged(await w.report(8, 2, { corrected: 11 }))).reps, 11);
    const gone = await w.report(9, 1, { deleted: true });
    assert.equal(await w.logged(gone), null);
    assert.ok(gone, 'the report itself is kept');
  }));

  test('the same report twice is one row', () => world(async (w) => {
    const at = ago(3);
    await w.c.query('insert into workset_reports (reps, occurred_at) values (8, $1)', [at]);
    await assert.rejects(w.c.query('insert into workset_reports (reps, occurred_at) values (8, $1)', [at]), { code: '23505' });
  }));

  test('signed-in and anonymous clients cannot read the armings', () => world(async (w) => {
    for (const role of ['anon', 'authenticated']) {
      await w.c.query('savepoint s');
      await w.c.query(`set local role ${role}`);
      await assert.rejects(w.c.query('select * from set_watcher_armings'), /permission denied/);
      await w.c.query('rollback to savepoint s');
    }
  }));
});
