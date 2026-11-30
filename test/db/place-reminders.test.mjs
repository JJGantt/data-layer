// Place reminders (migration 00233): a list item with a place and no due gets its due set by the
// location_points trigger the moment a point meets the condition, and from then on fires like any dated item.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

// The circle is at (10, 10); 0.0001 degrees of longitude there is about 11 m.
const item = (c, id, event, radius = 150) => c.query(
  `insert into list_items (id, list_id, text, place_event, place_lat, place_lon, place_radius_m, place_label, created, updated)
   values ($1, 'l_todo', $1, $2, 10, 10, $3, 'test', '2026-01-01T00:00', '2026-01-01T00:00')`, [id, event, radius]);
let tick = 0;
const point = (c, metresEast, acc, source = 'fix') => c.query(
  `insert into location_points (device, at, lat, lon, h_acc, source)
   values ('test', timestamptz '2020-01-01T00:00:00Z' + make_interval(secs => $1), 10, $2, $3, $4)`,
  [++tick, 10 + metresEast / 109_600, acc, source]);
const row = async (c, id) => (await c.query('select due, place_armed_at, place_fired_at from list_items where id = $1', [id])).rows[0];

describe('place reminders', () => {
  test('arrive fires on the first GPS-grade point inside', () => withRollback(async (c) => {
    await c.query("insert into lists (id, name) values ('l_todo', 'todo') on conflict do nothing");
    await item(c, 'a', 'arrive');
    await point(c, 50, 2000, 'move');          // inside, but the error bar is a city block: no
    assert.equal((await row(c, 'a')).due, null);
    await point(c, 50, 5);
    const r = await row(c, 'a');
    assert.match(r.due, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    assert.ok(r.place_fired_at);
  }));

  test('leave arms inside and fires only once clearly outside', () => withRollback(async (c) => {
    await c.query("insert into lists (id, name) values ('l_todo', 'todo') on conflict do nothing");
    await item(c, 'l', 'leave');
    await point(c, 400, 5);                     // outside before ever being there: not a leaving
    assert.equal((await row(c, 'l')).place_armed_at, null);
    await point(c, 30, 5);
    const armed = await row(c, 'l');
    assert.ok(armed.place_armed_at);
    assert.equal(armed.due, null);
    await point(c, 180, 40);                    // 180 m but could be 140: not clearly out
    assert.equal((await row(c, 'l')).due, null);
    await point(c, 300, 5);
    assert.ok((await row(c, 'l')).due);
  }));

  test("leave fires at once on the phone's depart visit at the place", () => withRollback(async (c) => {
    await c.query("insert into lists (id, name) values ('l_todo', 'todo') on conflict do nothing");
    await item(c, 'd', 'leave');
    await point(c, 5, 26, 'depart');
    assert.ok((await row(c, 'd')).place_fired_at);
  }));

  test('a fired, completed or deleted item is left alone', () => withRollback(async (c) => {
    await c.query("insert into lists (id, name) values ('l_todo', 'todo') on conflict do nothing");
    await item(c, 'f', 'arrive');
    await point(c, 10, 5);
    const first = await row(c, 'f');
    await item(c, 'x', 'arrive');
    await c.query("update list_items set completed_at = '2026-01-01T00:00' where id = 'x'");
    await point(c, 10, 5);
    assert.deepEqual(await row(c, 'f'), first);
    assert.equal((await row(c, 'x')).due, null);
  }));
});
