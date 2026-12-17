// The day's More info (migration 00358): a frame or the companion app queues a link for one person's phones with
// frame_send_link, which wakes the game server; frame_push_recipients says who has a phone registered. The flag
// takes the reason `match`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const frame = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'pi-slyter' } };
const phone = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'phone-jared' } };
const user = { role: 'authenticated', app_metadata: {} };
const URL_ = 'https://en.wikipedia.org/wiki/Remedios_Varo';

const as = async (c, claims, sql, args) => {
  await c.query('savepoint s');
  await c.query('set local role authenticated');
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  try {
    return await c.query(sql, args);
  } finally {
    await c.query('rollback to savepoint s');
  }
};

// The wake is an HTTP request (pg_net); here it only records that it was asked for.
async function stubWake(c) {
  await c.query('create table if not exists public.test_wakes (src text)');
  await c.query(`create or replace function public.frame_push_wake(p_from text default 'change') returns void
    language sql security definer set search_path = public as 'insert into public.test_wakes values (p_from)'`);
}

const send = 'select public.frame_send_link($1, $2, $3)';

describe('frame_send_link', () => {
  test('a frame or a phone queues a link for one person and wakes the server', () => withRollback(async (c) => {
    await stubWake(c);
    for (const who of [frame, phone]) {
      await c.query('set local role authenticated');
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(who)]);
      await c.query(send, ['p-patti', "Remedios Varo's birthday, 1908", URL_]);
      await c.query('reset role');
    }
    const { rows } = await c.query('select recipient, notice, payload, game_id from frame_push_outbox order by id');
    assert.deepEqual(rows, Array(2).fill({ recipient: 'p-patti', notice: 'link', game_id: null,
      payload: { title: "Remedios Varo's birthday, 1908", url: URL_ } }));
    assert.deepEqual((await c.query('select src from test_wakes')).rows, [{ src: 'link' }, { src: 'link' }]);
  }));

  test('a sign-in that is not a frame is refused', () => withRollback(async (c) => {
    await stubWake(c);
    await assert.rejects(as(c, user, send, ['p-patti', 't', URL_]), /not a frame/);
  }));

  test('a bad recipient, address or title is refused', () => withRollback(async (c) => {
    await stubWake(c);
    await assert.rejects(as(c, frame, send, ['app-guest:1b4e28ba-2fa1-11d2-883f-0016d3cca427', 't', URL_]), /invalid recipient/);
    await assert.rejects(as(c, frame, send, ['p-patti', 't', 'http://example.org']), /invalid url/);
    await assert.rejects(as(c, frame, send, ['p-patti', 't', 'javascript:alert(1)']), /invalid url/);
    await assert.rejects(as(c, frame, send, ['p-patti', '  ', URL_]), /invalid title/);
    await assert.rejects(as(c, frame, send, ['p-patti', 'x'.repeat(301), URL_]), /invalid title/);
  }));

  test('frames cannot read the queue or write it directly', () => withRollback(async (c) => {
    await assert.rejects(as(c, frame, 'select 1 from frame_push_outbox'), /permission denied/);
    await assert.rejects(as(c, frame, "insert into frame_push_outbox (recipient, notice) values ('p-patti', 'link')"),
      /permission denied/);
  }));
});

describe('frame_push_recipients', () => {
  test('a frame sees which people have a phone registered, each once, and no tokens', () => withRollback(async (c) => {
    await c.query(`insert into frame_push_devices (token, recipient, env, app) values
      ('${'aa'.repeat(32)}', 'p-patti', 'production', 'phone'), ('${'bb'.repeat(32)}', 'p-patti', 'sandbox', 'phone'),
      ('${'cc'.repeat(32)}', 'p-jared', 'production', 'watch')`);
    const { rows } = await as(c, frame, 'select * from public.frame_push_recipients() r order by 1');
    assert.deepEqual(rows.map((r) => Object.values(r)[0]), ['p-patti']);
    assert.deepEqual((await as(c, user, 'select * from public.frame_push_recipients()')).rows, []);
  }));
});

describe('the flag', () => {
  test('takes the reason match', () => withRollback(async (c) => {
    await c.query("insert into frame_dislikes (guid, holiday, reason, frame, removed) values ('g', true, 'match', 'pi-x', false)");
    await c.query('savepoint bad');
    await assert.rejects(c.query("insert into frame_dislikes (guid, holiday, reason, frame, removed) values ('g', true, 'nope', 'pi-x', false)"),
      /check constraint/);
    await c.query('rollback to savepoint bad');
    const { rows } = await as(c, frame, "select public.frame_dislike_media('no-such-guid', 'match') as ok");
    assert.equal(rows[0].ok, false);
  }));
});
