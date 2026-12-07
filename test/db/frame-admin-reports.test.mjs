// Send screenshot from an admin phone (migration 00279). Only a frame user with app_metadata.admin = true
// may add a report row, as itself, and upload its frame-report-<uuid>.png to shared-images; no frame reads,
// changes or deletes a report.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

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

const admin = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'phone-jared', admin: true } };
const plain = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'kitchen' } };
const user = { role: 'authenticated', app_metadata: { admin: true } };
const IMG = 'frame-report-0f0f0f0f-1111-2222-3333-444455556666.png';
const insertRow = 'insert into frame_admin_reports (image, state) values ($1, $2)';

// The test database's storage.objects is a stub; on Supabase the table has RLS on and authenticated may
// insert, subject to the policies.
async function storageAsSupabase(c) {
  await c.query('alter table storage.objects enable row level security');
  await c.query('grant usage on schema storage to authenticated');
  await c.query('grant insert on storage.objects to authenticated');
}

describe('frame_admin_reports', () => {
  test('an admin frame adds a report, stamped with its own frame', () => withRollback(async (c) => {
    // Without `returning`, which needs a select grant the frames do not have; read back as the owner.
    await c.query('set local role authenticated');
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(admin)]);
    await c.query('insert into frame_admin_reports (image, state) values ($1, $2)', [IMG, '{"test":true}']);
    await c.query('reset role');
    const { rows } = await c.query('select frame, state from frame_admin_reports');
    assert.deepEqual(rows, [{ frame: 'phone-jared', state: { test: true } }]);
  }));

  test('a frame that is not an admin, or an admin claim on a non-frame user, is refused', () => withRollback(async (c) => {
    await assert.rejects(as(c, plain, insertRow, [IMG, '{}']), /row-level security/);
    await assert.rejects(as(c, user, insertRow, [IMG, '{}']), /row-level security/);
  }));

  test('an admin frame cannot report as another frame or name another file', () => withRollback(async (c) => {
    await assert.rejects(as(c, admin, "insert into frame_admin_reports (frame, image) values ('kitchen', $1)", [IMG]),
      /row-level security/);
    await assert.rejects(as(c, admin, "insert into frame_admin_reports (image) values ('../x.png')"), /check constraint/);
  }));

  test('no frame reads, changes or deletes a report', () => withRollback(async (c) => {
    await c.query('insert into frame_admin_reports (frame, image) values ($1, $2)', ['phone-jared', IMG]);
    await assert.rejects(as(c, admin, 'select 1 from frame_admin_reports'), /permission denied/);
    await assert.rejects(as(c, admin, "update frame_admin_reports set error = 'x'"), /permission denied/);
    await assert.rejects(as(c, admin, 'delete from frame_admin_reports'), /permission denied/);
  }));
});

describe('frame report uploads to shared-images', () => {
  const upload = "insert into storage.objects (bucket_id, name) values ($1, $2)";

  test('an admin frame uploads frame-report-<uuid>.png', () => withRollback(async (c) => {
    await storageAsSupabase(c);
    assert.equal((await as(c, admin, upload, ['shared-images', IMG])).rowCount, 1);
  }));

  test('only that name, only that bucket, only an admin frame', () => withRollback(async (c) => {
    await storageAsSupabase(c);
    await assert.rejects(as(c, admin, upload, ['shared-images', 'other.png']), /row-level security/);
    await assert.rejects(as(c, admin, upload, ['family-frame', IMG]), /row-level security/);
    await assert.rejects(as(c, plain, upload, ['shared-images', IMG]), /row-level security/);
  }));

  test('the bucket takes PNG', () => withRollback(async (c) => {
    const { rows } = await c.query("select 'image/png' = any(allowed_mime_types) as ok from storage.buckets where id = 'shared-images'");
    assert.deepEqual(rows, [{ ok: true }]);
  }));
});
