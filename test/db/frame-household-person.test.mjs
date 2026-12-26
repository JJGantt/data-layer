// Whose sign-in a frame_households row is (migration 00399): a person's phone has its player id, a frame none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

test('a phone made for a person carries the person, a frame does not', () => withRollback(async (c) => {
  const made = async (meta) => {
    const { rows: [u] } = await c.query('insert into auth.users (id, raw_app_meta_data) values (gen_random_uuid(), $1) returning id', [meta]);
    await c.query(`insert into frame_households (user_id, household) values ($1, 'gantt')`, [u.id]);
    return (await c.query('select person from frame_households where user_id = $1', [u.id])).rows[0].person;
  };
  assert.equal(await made({ role: 'frame', frame: 'phone-patti', person: 'p-patti' }), 'p-patti');
  assert.equal(await made({ role: 'frame', frame: 'gantt' }), null);
}));
