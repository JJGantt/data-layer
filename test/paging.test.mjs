// Reads that can pass the server's 1000-row cap bring back every row (src/paging.ts). The fake server cuts an answer
// at 1000 rows as the real one does.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRest } from './fakeRest.mjs';

const db = await fakeRest({ music_artists: 'key', music_skips: 'catalog_id' });
const { allRows } = await import('../dist/paging.js');
const lists = await import('../dist/lists.js');
const { listSessions, turnSummaries, listedSessions, formatSessions } = await import('../dist/desk.js');
const { fixAt } = await import('../dist/location.js');
const { samples } = await import('../dist/appleHealth.js');
const { listRecipes } = await import('../dist/recipes.js');
const { getCatalog } = await import('../dist/workouts.js');
const { listItems: shoppingItems } = await import('../dist/shopping.js');
after(() => db.close());
beforeEach(() => { db.tables = {}; });

const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const pad = (i) => String(i).padStart(5, '0');
const item = (o) => (i) => ({ id: pad(i), list_id: 'l_todo', text: `t${i}`, deleted: false, completed_at: null, due: null, created: '2026-12-01T00:00:00', ...o(i) });

test('allRows reads to an empty page, whatever size the pages come back, and throws a failed one', async () => {
  const all = many(2500, (i) => i);
  assert.deepEqual(await allRows(async (from) => ({ data: all.slice(from, from + 700) })), all);   // a cap lower than asked for
  assert.deepEqual(await allRows(async () => ({ data: [] })), []);
  await assert.rejects(allRows(async (from) => (from ? { data: null, error: { message: 'down' } } : { data: [1] })), /down/);
});

test('list items: open, dated and completed', async () => {
  db.tables.list_items = [...many(1500, item(() => ({ due: '2026-12-01', scheduled_at: '2026-12-01T09:00' }))),
    ...many(1200, (i) => ({ ...item(() => ({ completed_at: '2026-12-02T10:00' }))(i), id: `done${pad(i)}` }))];
  const ids = (rows) => new Set(rows.map((r) => r.id)).size;
  assert.equal(ids(await lists.listItems('l_todo')), 1500);
  assert.equal(ids(await lists.dueItems()), 1500);
  assert.equal(ids(await lists.completedItems()), 1200);
});

test('sessions', async () => {
  db.tables.desk_sessions = many(1300, (i) => ({ id: pad(i), last_seen: '2026-12-01', status: 'evicted' }));
  assert.equal((await listSessions()).length, 1300);
});

test('the last answer of every session, of more sessions than one URL can name', async () => {
  const at = '2026-12-01T10:00:00+00:00', id = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const rows = many(700, (i) => ({ id: pad(i), claude_session_id: id(i), reply_at: at }));
  db.tables.desk_turns = rows.map((r, i) => ({ conversation: r.claude_session_id, at, summary: `did ${i}` }));
  const got = await turnSummaries(rows);
  assert.equal(got.size, 700);
  assert.equal(got.get(id(699)), 'did 699');
});

test('the session listing: every running and pinned one, 15 parked, the rest counted', () => {
  const rows = many(60, (i) => ({ id: pad(i), n: i + 1, repo: 'r', worker: 'mac-desk', status: i < 20 ? 'resident' : 'parked', pinned: i >= 58 }));
  const listed = listedSessions(rows);
  assert.deepEqual(listed.map((r) => r.n), [...many(35, (i) => i + 1), 59, 60]);
  const text = formatSessions(rows);
  assert.equal(text.match(/^- \*\*/gm).length, listed.length);
  assert.match(text, /and 23 older parked/);
});

test('where he was at a moment is the last fix before it, however many the hours before hold', async () => {
  const at = Date.parse('2026-12-01T20:00:00Z');
  db.tables.location_points = many(2200, (i) => ({ device: 'phone', lat: i, lon: 0, h_acc: 5, source: 'gps', at: new Date(at - (2200 - i) * 10_000).toISOString() }));
  assert.equal((await fixAt(at)).lat, 2199);
});

test('health readings: as many as asked for, up to 2000, and no more', async () => {
  db.tables.health_samples = many(2600, (i) => ({ id: pad(i), type: 'heartRate', value: i, unit: 'bpm', label: null, source: null, metadata: null,
    start_at: new Date(Date.parse('2026-12-01T12:00:00Z') + i * 1000).toISOString(), end_at: '2026-12-01T12:00:00Z' }));
  const lines = async (limit) => (await samples('heartRate', '2026-12-01', '2026-12-01', limit)).split('\n').filter((l) => /^\S.*\d\d:\d\d/.test(l)).length;
  const few = await lines(500);
  assert.equal(await lines(2000) - few, 1500);
});

test('every recipe keeps its last ingredients, and every exercise its muscles', async () => {
  db.tables.recipes = many(150, (i) => ({ id: `r${pad(i)}`, name: `R${pad(i)}`, notes: '' }));
  db.tables.recipe_ingredients = many(1500, (i) => ({ id: i, recipe_id: `r${pad(i % 150)}`, food: `f${i}`, amount: 1, unit: 'cup', sort_order: Math.floor(i / 150), calories: 10, protein_g: 1, carbs_g: 1, fat_g: 0 }));
  assert.deepEqual([...new Set((await listRecipes()).map((r) => r.ingredients.length))], [10]);
  db.tables.exercise_catalog = many(400, (i) => ({ id: i, name: `E${pad(i)}`, categories: ['push'] }));
  db.tables.exercise_muscles = many(1200, (i) => ({ exercise_id: Math.floor(i / 3), name: `E${pad(Math.floor(i / 3))}`, muscle: `m${i % 3}`, contribution: 1 }));
  assert.deepEqual([...new Set((await getCatalog()).exercises.map((e) => Object.keys(e.muscles).length))], [3]);
});

test('saved shopping items', async () => {
  db.tables.shopping_items = many(1100, (i) => ({ id: i, retailer: i % 2 ? 'walmart' : 'amazon', item_id: pad(i), name: `n${i}`, category: null }));
  assert.equal((await shoppingItems()).length, 1100);
  assert.equal((await shoppingItems('walmart')).length, 550);
});
