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
  feeder: [
    ["update feeder_commands set claimed_by = 'pi' where status = 'pending' and claimed_by is null", 'feeder_commands',
      "insert into feeder_commands (portions) values (1)"],
    ["insert into feeder_feeds (kind, portions, fed_at) values ('manual', 1, now()) on conflict do nothing", 'feeder_feeds'],
    ["insert into device_status (device, name, online) values ('cat-feeder', 'Cat Feeder', true) " +
      'on conflict (device) do update set online = excluded.online', 'device_status'],
  ],
  litter: [
    ["insert into litter_events (ts, device, event) values (now(), 'LR4C149149', 'visit')", 'litter_events'],
    ["insert into device_status (device, name, online) values ('LR4C149149', 'Litter-Robot', true) " +
      'on conflict (device) do update set online = excluded.online', 'device_status'],
  ],
  nutrition: [
    ["insert into gnl_logs (event) values ('t')", 'gnl_logs'],
  ],
  govee: [
    ["update govee_devices set iot_topic = 't' where device_id = 'd'", 'govee_devices',
      "insert into govee_devices (key, device_id, sku, display_name) values ('k', 'd', 'H1', 'Lamp')"],
    // sync_devices.py's upsert: a lamp it has not seen is an insert
    ["insert into govee_devices (key, device_id, sku, display_name) values ('k2', 'd2', 'H1', 'Lamp') " +
      'on conflict (key) do update set display_name = excluded.display_name', 'govee_devices'],
  ],
};

describe('service logins', () => {
  for (const [name, writes] of Object.entries(WRITES)) {
    // [sql, table, seed]: a write that is an UPDATE has a seed, the row it changes, written first with
    // full rights; RLS hides that row from an outsider, so its update changes nothing rather than failing.
    for (const [sql, table, seed] of writes) {
      test(`${name} writes and reads ${table}`, () => withRollback(async (c) => {
        if (seed) await c.query(seed);
        const w = await as(c, svc(name), sql);
        assert.equal(w.rowCount, 1);
        // `as` rolls its own write back, so only the seed (or a row written with full rights) is left to read.
        if (!seed) await c.query(sql);
        const { rows } = await as(c, svc(name), `select count(*)::int n from ${table}`);
        assert.ok(rows[0].n >= 1);
      }));
      for (const [who, claims] of Object.entries(OUTSIDERS)) {
        test(`${who} can neither write nor read ${table}`, () => withRollback(async (c) => {
          if (seed) {
            await c.query(seed);
            const w = await as(c, claims, sql).catch((e) => e);
            assert.ok(w instanceof Error ? /permission denied/.test(w.message) : w.rowCount === 0);
          } else {
            await assert.rejects(as(c, claims, sql), /row-level security|permission denied/);
            await c.query(sql);   // a row exists, written with full rights
          }
          const { rows } = await as(c, claims, `select count(*)::int n from ${table}`);
          assert.equal(rows[0].n, 0);
        }));
      }
    }
  }

  test('the feeder can neither queue a feed nor touch another device', () => withRollback(async (c) => {
    await assert.rejects(as(c, svc('feeder'), 'insert into feeder_commands (portions) values (12)'), /permission denied/);
    await assert.rejects(as(c, svc('feeder'), "insert into device_status (device, online) values ('front-door', true)"),
      /row-level security/);
    await c.query("insert into device_status (device, status) values ('front-door', 'locked')");
    const upd = await as(c, svc('feeder'), "update device_status set status = 'unlocked' where device = 'front-door'");
    assert.equal(upd.rowCount, 0);
  }));

  test("the litter watcher touches only the robot's status row", () => withRollback(async (c) => {
    await c.query("insert into device_status (device, status) values ('cat-feeder', 'idle')");
    const upd = await as(c, svc('litter'), "update device_status set status = 'x' where device = 'cat-feeder'");
    assert.equal(upd.rowCount, 0);
    await assert.rejects(as(c, svc('litter'), "insert into device_status (device) values ('front-door')"),
      /row-level security/);
  }));

  // The rented Mac (00379). Frames read some of these tables by their own policies, so it is not in WRITES.
  const LIST = "insert into frame_date_lists (mmdd, source, data, fetched_at) values ('02-30', 'works', '{}', now()) " +
    'on conflict (mmdd, source) do update set data = excluded.data';
  test("the rented Mac writes the frame's tables, and no other login does by its policies", () => withRollback(async (c) => {
    assert.equal((await as(c, svc('frame-mac'), LIST)).rowCount, 1);
    for (const claims of Object.values(OUTSIDERS)) {
      await assert.rejects(as(c, claims, LIST), /row-level security|permission denied/);
    }
  }));
  test('the rented Mac beats only its own presence row', () => withRollback(async (c) => {
    const beat = (w) => `insert into worker_presence (worker, last_seen) values ('${w}', now()) ` +
      'on conflict (worker) do update set last_seen = excluded.last_seen';
    assert.equal((await as(c, svc('frame-mac'), beat('frame-holiday-requests'))).rowCount, 1);
    await assert.rejects(as(c, svc('frame-mac'), beat('fly')), /row-level security/);
  }));
  test('the rented Mac stores files in the frame bucket alone', () => withRollback(async (c) => {
    const put = (b) => `insert into storage.objects (bucket_id, name) values ('${b}', 't.jpg')`;
    await c.query("insert into storage.buckets (id, name) values ('non-local-frame', 'non-local-frame'), ('voice-clips', 'voice-clips') on conflict do nothing");
    assert.equal((await as(c, svc('frame-mac'), put('non-local-frame'))).rowCount, 1);
    await assert.rejects(as(c, svc('frame-mac'), put('voice-clips')), /row-level security/);
  }));

  // The backup of the frames' pictures on the rented Mac (00411).
  test('the picture backup reads the two frame buckets and nothing else, and changes nothing', () => withRollback(async (c) => {
    const files = { 'non-local-frame': ['a.jpg', 'originals/b.jpg', 'holiday-edits/voice.m4a'], 'family-frame': ['c.jpg'],
      'voice-clips': ['d.m4a'], transcripts: ['e.jsonl'], 'shared-images': ['f.png'] };
    for (const [b, names] of Object.entries(files)) {
      await c.query('insert into storage.buckets (id, name) values ($1, $1) on conflict do nothing', [b]);
      for (const n of names) await c.query('insert into storage.objects (bucket_id, name) values ($1, $2)', [b, n]);
    }
    const { rows } = await as(c, svc('frame-backup'), 'select name from storage.objects order by name');
    assert.deepEqual(rows.map((r) => r.name), ['a.jpg', 'c.jpg', 'originals/b.jpg']);
    await assert.rejects(as(c, svc('frame-backup'), "insert into storage.objects (bucket_id, name) values ('non-local-frame', 'x.jpg')"),
      /row-level security/);
    for (const sql of ["update storage.objects set name = 'y.jpg'", 'delete from storage.objects']) {
      const r = await as(c, svc('frame-backup'), sql).catch((e) => e);
      assert.ok(r instanceof Error || r.rowCount === 0, sql);
    }
    for (const claims of Object.values(OUTSIDERS)) {
      const seen = await as(c, claims, "select name from storage.objects where bucket_id = 'non-local-frame' and name like 'originals/%'");
      assert.equal(seen.rowCount, 0);
    }
    for (const t of ['frame_media', 'list_items', 'texts']) {
      const r = await as(c, svc('frame-backup'), `select 1 from ${t}`).catch((e) => e);
      assert.ok(r instanceof Error ? /permission denied/.test(r.message) : r.rowCount === 0, t);
    }
  }));

  // The rented Mac's texts (00402): it hands texts over and sends what is queued, and learns nothing else.
  const TEXT = "insert into texts (guid, thread, is_from_me, sent_at, stored_by) values ('g', '+15550001', false, now(), 'm') on conflict (guid) do nothing";
  const SEND = "insert into text_sends (to_handle, body) values ('+15550001', 'hi')";
  test('the texts login adds a text, again without failing, and cannot read or change one', () => withRollback(async (c) => {
    assert.equal((await as(c, svc('texts-mac'), TEXT)).rowCount, 1);
    await c.query(TEXT);
    assert.equal((await as(c, svc('texts-mac'), TEXT)).rowCount, 0);
    for (const sql of ['select body from texts', "update texts set body = 'x'", 'delete from texts']) {
      await assert.rejects(as(c, svc('texts-mac'), sql), /permission denied/, sql);
    }
  }));
  test('the texts login claims and finishes a send, and cannot add, redirect or reword one', () => withRollback(async (c) => {
    await c.query(SEND);
    const claim = "update text_sends set claimed_by = 'mac-rented', status = 'sending' where claimed_by is null returning id";
    assert.equal((await as(c, svc('texts-mac'), claim)).rowCount, 1);
    for (const sql of [SEND, "update text_sends set to_handle = '+1999'", "update text_sends set body = 'x'", 'delete from text_sends']) {
      await assert.rejects(as(c, svc('texts-mac'), sql), /permission denied/, sql);
    }
  }));
  test('no other login reaches the texts or the sends', () => withRollback(async (c) => {
    await c.query(TEXT); await c.query(SEND);
    for (const claims of [...Object.values(OUTSIDERS), svc('frame-mac')]) {
      await assert.rejects(as(c, claims, TEXT.replace("'g'", "'h'")), /row-level security|permission denied/);
      await assert.rejects(as(c, claims, 'select body from texts'), /permission denied/);
      assert.equal((await as(c, claims, 'select guid from texts')).rowCount, 0);
      assert.equal((await as(c, claims, 'select 1 from text_sends')).rowCount, 0);
      assert.equal((await as(c, claims, "update text_sends set status = 'sent'")).rowCount, 0);
    }
  }));

  test('a service reaches none of the life data', () => withRollback(async (c) => {
    for (const t of ['list_items', 'voice_requests', 'desk_commands', 'door_commands', 'hub_sessions']) {
      await assert.rejects(as(c, svc('surf'), `select 1 from ${t}`), /permission denied/, t);
      await assert.rejects(as(c, svc('frame-mac'), `select 1 from ${t}`), /permission denied/, t);
    }
  }));
});
