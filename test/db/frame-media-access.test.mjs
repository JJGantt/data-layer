// Who may read the Non-Local Frame's photos (migration 00240). A frame signs in as a Supabase Auth user
// whose app_metadata.role is 'frame'; email sign-up is open on this project, so any other signed-in
// user, and anon, must see nothing. A frame sees only finished photos.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const as = async (c, role, claims, sql) => {
  await c.query('savepoint s');
  await c.query(`set local role ${role}`);
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  try {
    return await c.query(sql);
  } finally {
    await c.query('rollback to savepoint s');
  }
};

async function seed(c) {
  await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path)
                 values ('a-ready', 'm1', now(), 'test', 'ready', '2026/11/a.jpg'),
                        ('a-busy', 'm2', now(), 'test', 'processing', null)`);
}

const frame = { role: 'authenticated', app_metadata: { role: 'frame' } };
const user = { role: 'authenticated', app_metadata: {} };

describe('frame_media access', () => {
  test('a frame reads ready photos only', () => withRollback(async (c) => {
    await seed(c);
    const { rows } = await as(c, 'authenticated', frame, 'select attachment_guid from frame_media');
    assert.deepEqual(rows.map((r) => r.attachment_guid), ['a-ready']);
  }));

  test('another signed-in user reads nothing', () => withRollback(async (c) => {
    await seed(c);
    assert.equal((await as(c, 'authenticated', user, 'select 1 from frame_media')).rowCount, 0);
  }));

  test('anon cannot read', () => withRollback(async (c) => {
    await seed(c);
    await assert.rejects(as(c, 'anon', {}, 'select 1 from frame_media'), /permission denied/);
  }));

  test('a frame cannot write', () => withRollback(async (c) => {
    await seed(c);
    await assert.rejects(
      as(c, 'authenticated', frame, "update frame_media set status = 'failed'"), /permission denied/);
  }));
});
