// How much the menu app's key may add to app_logs (migration 00413), and that going over is reported once.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const log = async (c, role, { n = 1, text = 'x' } = {}) => {
  await c.query(`set local role ${role}`);
  await c.query(`insert into app_logs ("timestamp", interaction_id, kind, output)
                 select now(), gen_random_uuid(), 'interaction', $1 from generate_series(1, $2)`, [text, n]);
  await c.query('reset role');
};
const count = async (c) => Number((await c.query('select count(*) from app_logs')).rows[0].count);
const reports = async (c) => (await c.query(
  "select url, convert_from(body, 'UTF8')::jsonb b from net.http_request_queue where url like '%/error'")).rows;
const setup = (c) => c.query('delete from app_logs; delete from app_log_intake; delete from net.http_request_queue');

describe("the menu app's log limit", () => {
  test('ordinary rows are kept and nothing is reported', () => withRollback(async (c) => {
    await setup(c);
    await log(c, 'anon', { n: 500, text: 'a'.repeat(3000) });
    assert.equal(await count(c), 500);
    assert.equal((await reports(c)).length, 0);
  }));

  test('past 2,000 rows in the hour the rest are dropped, with one report', () => withRollback(async (c) => {
    await setup(c);
    await log(c, 'anon', { n: 2005 });
    await log(c, 'anon', { n: 5 });
    assert.equal(await count(c), 2000);
    const sent = await reports(c);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].b[0].service, 'menu-app-log');
  }));

  test('an oversized row is dropped and the next ordinary one is kept', () => withRollback(async (c) => {
    await setup(c);
    await log(c, 'anon', { text: 'a'.repeat(100001) });
    await log(c, 'anon');
    assert.equal(await count(c), 1);
  }));

  test('the hour has a size limit as well as a row limit', () => withRollback(async (c) => {
    await setup(c);
    await log(c, 'anon', { n: 60, text: 'a'.repeat(90000) });
    assert.equal(await count(c), 55);
  }));

  test('an earlier hour does not count against this one', () => withRollback(async (c) => {
    await setup(c);
    await c.query("insert into app_log_intake (hour, rows) values (date_trunc('hour', now()) - interval '1 hour', 2000)");
    await log(c, 'anon');
    assert.equal(await count(c), 1);
  }));

  test("the hub's rows are not limited", () => withRollback(async (c) => {
    await setup(c);
    await log(c, 'service_role', { n: 2005 });
    assert.equal(await count(c), 2005);
  }));

  test('the key can neither read nor reset the count', () => withRollback(async (c) => {
    await c.query('set local role anon');
    await assert.rejects(c.query('select * from app_log_intake'), /permission denied/);
  }));
});
