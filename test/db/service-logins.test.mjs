// Service logins (migration 00309 on): a service signed in as its own user reaches its own tables and
// nothing else, and no other signed-in user (a frame, another service, a user with no role) reaches them.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const as = async (c, claims, sql, params = []) => {
  await c.query('savepoint s');
  await c.query('set local role authenticated');
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  try {
    return await c.query(sql, params);
  } finally {
    await c.query('rollback to savepoint s');
  }
};
const svc = (name) => ({ role: 'authenticated', app_metadata: { role: 'service', svc: name } });
const OUTSIDERS = {
  'another service': svc('someone-else'),
  'a frame': { role: 'authenticated', app_metadata: { role: 'frame', frame: 'x' } },
  'a user with no role': { role: 'authenticated', app_metadata: {} },
  // A user could put anything in user_metadata; only app_metadata counts.
  'a user claiming the service in user_metadata': { role: 'authenticated', app_metadata: {},
    user_metadata: { role: 'service', svc: 'surf' } },
};

// Each service, and a write it makes in its real form.
const WRITES = {
  surf: [
    ["insert into surf_hours (spot_id, ts, hour_utc, lead_hours, source_captured_at) values ('s', 1700000000, now(), 0, now()) " +
      'on conflict (spot_id, ts) do update set lead_hours = excluded.lead_hours', 'surf_hours'],
    ["insert into water_readings (station, ts, water_f) values ('41112', now(), 70) " +
      'on conflict (station, ts) do update set water_f = excluded.water_f', 'water_readings'],
    ["insert into surf_snapshots (captured_at, spot_id, slug, rows) values (now(), 's', 'x', '[]')", 'surf_snapshots'],
  ],
};

describe('service logins', () => {
  for (const [name, writes] of Object.entries(WRITES)) {
    for (const [sql, table] of writes) {
      test(`${name} writes and reads ${table}`, () => withRollback(async (c) => {
        await as(c, svc(name), sql);
        const { rows } = await as(c, svc(name), `select count(*)::int n from ${table}`);
        assert.ok(rows[0].n >= 0);
      }));
      for (const [who, claims] of Object.entries(OUTSIDERS)) {
        test(`${who} can neither write nor read ${table}`, () => withRollback(async (c) => {
          await assert.rejects(as(c, claims, sql), /row-level security|permission denied/);
          await c.query(sql);   // a row exists, written with full rights
          const { rows } = await as(c, claims, `select count(*)::int n from ${table}`);
          assert.equal(rows[0].n, 0);
        }));
      }
    }
  }

  test('a service reaches none of the life data', () => withRollback(async (c) => {
    for (const t of ['list_items', 'voice_requests', 'desk_commands', 'door_commands', 'hub_sessions']) {
      await assert.rejects(as(c, svc('surf'), `select 1 from ${t}`), /permission denied/, t);
    }
  }));
});
