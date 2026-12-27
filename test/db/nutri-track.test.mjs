// nutri_track_apply (00416): the app's rows land once, follow its edits and deletes, and never touch a row logged here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const apply = async (c, ...changes) => (await c.query('select nutri_track_apply($1::jsonb) as r', [JSON.stringify(changes)])).rows[0].r;
const entry = (over = {}) => ({ day: '1990-01-01', occurred_at: '1990-01-01T12:00:00', logged_at: '1990-01-01T12:01:00', name: 'Rice',
  ingredients: [{ name: '100 g rice', food: 'rice', amount: 100, unit: 'g', calories: 130, protein_g: 2.7, carbs_g: 28, fat_g: 0.3 }],
  calories: 130, protein_g: 2.7, carbs_g: 28, fat_g: 0.3, veg_g: 0, dark_green_g: 0, fruit_g: 0, staged: false, ...over });
const set = (over = {}) => ({ occurred_at: '1990-01-01T12:00:00', weight_lbs: 100, reps: 8, note: null, exercise: 'Mirror press',
  categories: ['push'], muscles: { chest: 1, triceps: 0.5 }, ...over });
const entries = async (c) => (await c.query("select * from nutrition_entries where date = '1990-01-01' order by name")).rows;
const sets = async (c) => (await c.query("select * from sets where occurred_at like '1990-%' order by id")).rows;

test('an entry lands once, follows an edit, and goes when deleted', () => withRollback(async (c) => {
  for (const _ of [1, 2]) assert.deepEqual((await apply(c, { kind: 'entry', id: 'e1', row: entry() })).applied, ['e1']);
  let [r, ...more] = await entries(c);
  assert.equal(more.length, 0); assert.equal(r.quantity, 1); assert.equal(r.ingredients[0].food, 'rice'); assert.equal(r.staged, false);
  const id = r.id;
  await apply(c, { kind: 'entry', id: 'e1', row: entry({ name: 'Brown rice', calories: 140, staged: true }) });
  [r] = await entries(c);
  assert.deepEqual([r.id, r.name, r.calories, r.staged], [id, 'Brown rice', 140, true]);
  await apply(c, { kind: 'entry', id: 'e1', row: null });
  assert.equal((await entries(c)).length, 0);
}));

test('a set lands on the exercise of that name whatever its case, and one the catalog lacks is added with its map', () => withRollback(async (c) => {
  await apply(c, { kind: 'set', id: 's1', row: set() }, { kind: 'set', id: 's2', row: set({ exercise: 'MIRROR PRESS', reps: 9 }) });
  const rows = await sets(c);
  assert.deepEqual(rows.map((r) => [r.exercise, r.reps]), [['Mirror press', 8], ['Mirror press', 9]]);
  assert.equal(rows[0].exercise_id, rows[1].exercise_id);
  const { rows: m } = await c.query("select muscle, contribution from exercise_muscles where name = 'Mirror press' order by muscle");
  assert.deepEqual(m, [{ muscle: 'chest', contribution: 1 }, { muscle: 'triceps', contribution: 0.5 }]);
  await apply(c, { kind: 'set', id: 's1', row: set({ reps: 10 }) }, { kind: 'set', id: 's2', row: null });
  assert.deepEqual((await sets(c)).map((r) => r.reps), [10]);
}));

test('rows logged here are out of its reach, even by their own id', () => withRollback(async (c) => {
  await c.query("insert into nutrition_entries (id, date, occurred_at, name, logged) values ('mine', '1990-01-01', '1990-01-01T08:00:00', 'Mine', '1990-01-01T08:00:00')");
  await apply(c, { kind: 'entry', id: 'mine', row: entry({ name: 'Theirs' }) });
  await apply(c, { kind: 'entry', id: 'mine', row: null });
  assert.deepEqual((await entries(c)).map((r) => [r.id, r.name]), [['mine', 'Mine']]);
}));

test('one bad change fails alone', () => withRollback(async (c) => {
  const r = await apply(c, { kind: 'entry', id: 'bad', row: entry({ name: null }) }, { kind: 'weight', id: 'w', row: {} }, { kind: 'entry', id: 'good', row: entry() });
  assert.deepEqual(r.applied, ['good']); assert.deepEqual(r.failed.map((f) => f.id), ['bad', 'w']);
}));

test('only the service role may call it', () => withRollback(async (c) => {
  const { rows: [r] } = await c.query("select has_function_privilege('anon', 'nutri_track_apply(jsonb)', 'execute') as anon, has_function_privilege('authenticated', 'nutri_track_apply(jsonb)', 'execute') as auth, has_function_privilege('service_role', 'nutri_track_apply(jsonb)', 'execute') as service");
  assert.deepEqual(r, { anon: false, auth: false, service: true });
}));
