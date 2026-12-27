// frame_shown_versions (migrations 00349, 00379, 00409): the holiday versions a frame on a wall has shown since a moment,
// each once with when it was first shown (non-local-frame faces/day_plan.py shown_ledger, holiday_requests.py unshown).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const T = (day, hour = 12) => `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00Z`;

async function seed(c, shown) {
  await c.query('delete from frame_shown_log');
  await c.query("insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path) values ('p', 'm', now(), 'test', 'ready', 'x.jpg')");
  for (const [guid, idea, occasion] of [['a', 'comic. A page', 'Comic Day'], ['b', 'poster. A bill', 'Poster Day']]) {
    await c.query(`insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, casting)
                   values ($1, 'p', '12-20', 'cartoon', 'x.jpg', 'y.jpg', $2)`, [guid, JSON.stringify({ idea, occasion })]);
  }
  for (const [device, guid, at] of shown) {
    await c.query('insert into frame_shown_log (device, guid, at) values ($1, $2, $3)', [device, guid, at]);
  }
}
const read = async (c, since) =>
  (await c.query('select * from frame_shown_versions($1) order by guid', [since])).rows
    .map((r) => ({ ...r, first_at: r.first_at.toISOString().replace('.000', '') }));
const readAs = async (c, claims) => {
  await c.query('set local role authenticated');
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: 'authenticated', ...claims })]);
  return read(c, T(1));
};

describe('frame_shown_versions', () => {
  test('gives each version once, with its texts and its first showing on any frame', () => withRollback(async (c) => {
    await seed(c, [['frame-nash', 'a', T(21)], ['frame-gantt', 'a', T(20)], ['frame-nash', 'a', T(22)], ['frame-nash', 'b', T(22)]]);
    assert.deepEqual(await read(c, T(1)), [
      { guid: 'a', holiday: '12-20', idea: 'comic. A page', occasion: 'Comic Day', first_at: T(20) },
      { guid: 'b', holiday: '12-20', idea: 'poster. A bill', occasion: 'Poster Day', first_at: T(22) },
    ]);
  }));

  test('counts only showings from the moment asked, that moment included', () => withRollback(async (c) => {
    await seed(c, [['frame-nash', 'a', T(10)], ['frame-nash', 'a', T(20)], ['frame-nash', 'b', T(10)]]);
    assert.deepEqual((await read(c, T(20))).map((r) => [r.guid, r.first_at]), [['a', T(20)]]);
  }));

  test('leaves out the emulator, the phone pages and the app, and original photos', () => withRollback(async (c) => {
    await seed(c, [['emulator', 'a', T(20)], ['phone-1', 'a', T(20)], ['app:1', 'a', T(20)], ['frame-nash', 'p', T(20)],
      ['emulator', 'b', T(20)], ['frame-nash', 'b', T(21)]]);
    assert.deepEqual((await read(c, T(1))).map((r) => [r.guid, r.first_at]), [['b', T(21)]]);
  }));

  test("answers the holiday worker's login and gives any other signed-in user no rows", () => withRollback(async (c) => {
    await seed(c, [['frame-nash', 'a', T(20)]]);
    await c.query('savepoint s');
    for (const [meta, rows] of [[{ role: 'service', svc: 'frame-mac' }, 1], [{ role: 'service', svc: 'surf' }, 0],
      [{ role: 'frame', frame: 'x' }, 0], [{}, 0]]) {
      assert.equal((await readAs(c, { app_metadata: meta })).length, rows, JSON.stringify(meta));
      await c.query('rollback to savepoint s');
    }
  }));

  test('refuses a caller who is not signed in', () => withRollback(async (c) => {
    await c.query('set local role anon');
    await assert.rejects(read(c, T(1)), /permission denied/);
  }));
});
