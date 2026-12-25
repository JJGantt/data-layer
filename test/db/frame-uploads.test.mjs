// Photos added to the frames' archive from a person's own phone (migration 00395): who may start one and store its
// file, whose rows a phone reads, how an upload moves, and what undoing one takes off the screens.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const MEGAN = 'aaaaaaaa-0000-4000-8000-000000000001', STUART = 'aaaaaaaa-0000-4000-8000-000000000002',
  EMU = 'aaaaaaaa-0000-4000-8000-000000000003', LOST = 'aaaaaaaa-0000-4000-8000-000000000004';
const phone = (sub, name) => ({ role: 'authenticated', sub,
  app_metadata: { role: 'frame', frame: `phone-${name}`, person: `p-${name}` } });
const megan = phone(MEGAN, 'megan'), stuart = phone(STUART, 'stuart'), lost = phone(LOST, 'lost');
const emulator = { role: 'authenticated', sub: EMU, app_metadata: { role: 'frame', frame: 'emulator' } };
const named = { role: 'authenticated', sub: EMU, app_metadata: { role: 'frame', frame: 'emulator', person: 'p-megan' } };
const guest = { role: 'authenticated', sub: MEGAN, app_metadata: { role: 'guest', frame: 'phone-megan', person: 'p-megan' } };
const mac = { role: 'authenticated', app_metadata: { role: 'service', svc: 'frame-mac' } };
const ID = '11111111-1111-4111-8111-111111111111', PATH = `uploads/${ID}.heic`;

const as = async (c, claims, sql, args) => {
  await c.query('savepoint s');
  await c.query('set local role authenticated');
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  // auth.uid() reads the older single setting in some Supabase images.
  await c.query("select set_config('request.jwt.claim.sub', $1, true)", [claims.sub || '']);
  try {
    const r = await c.query(sql, args);
    await c.query('release savepoint s');
    await c.query('reset role');
    return r;
  } catch (e) {
    await c.query('rollback to savepoint s');
    throw e;
  }
};
const start = (c, who, id = ID, ext = 'heic') => as(c, who, 'select * from frame_upload_start($1, $2)', [id, ext]);
const put = (c, who, path = PATH) =>
  as(c, who, "insert into storage.objects (bucket_id, name) values ('non-local-frame', $1)", [path]);
const stored = (c, who, id = ID) => as(c, who, 'select * from frame_upload_stored($1)', [id]);
const undo = (c, who, id = ID) => as(c, who, 'select * from frame_upload_undo($1)', [id]);
const row = async (c, id = ID) => (await c.query('select * from frame_uploads where id = $1', [id])).rows[0];

async function homes(c) {
  await c.query("set local session_replication_role = replica");
  await c.query(`insert into frame_households (user_id, household) values ($1, 'slyter'), ($2, 'slyter'),
                 ($3, 'slyter'), ($3, 'nash')`, [MEGAN, STUART, EMU]);
  await c.query("set local session_replication_role = origin");
}
// The upload as the watcher leaves it: its photo ready, the row added.
async function added(c, guid = 'import-abc') {
  await homes(c);
  await start(c, megan); await put(c, megan); await stored(c, megan);
  await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path)
                 values ($1, $1, now() - interval '1 year', 'test', 'ready', 'a.jpg')`, [guid]);
  await c.query(`insert into frame_holiday_media (guid, source_guid, style, storage_path, portrait_path)
                 values ('h-1', $1, 'cartoon', 'h/1.jpg', 'h/1p.jpg')`, [guid]);
  await c.query("update frame_uploads set status = 'added', attachment_guid = $1", [guid]);
}

describe('frame_uploads', () => {
  test("a person's phone starts one, stores its file and hands it to the Mac", () => withRollback(async (c) => {
    await homes(c);
    const { rows: [r] } = await start(c, megan);
    assert.deepEqual([r.path, r.person, r.household, r.status], [PATH, 'p-megan', 'slyter', 'uploading']);
    assert.equal((await start(c, megan)).rows[0].status, 'uploading', 'asked twice, one row');
    await assert.rejects(stored(c, megan), /not stored/, 'said before the file is there');
    await put(c, megan);
    assert.equal((await stored(c, megan)).rows[0].status, 'waiting');
    assert.equal((await row(c)).staged, true);
    assert.equal((await stored(c, megan)).rows[0].status, 'waiting', 'a lost answer may be asked again');
    await assert.rejects(put(c, megan), /row-level security/, 'the file is not replaced once handed over');
  }));

  test('the shared emulator, a guest, a phone in no household and another person are refused', () => withRollback(async (c) => {
    await homes(c);
    for (const who of [emulator, named, guest, lost]) await assert.rejects(start(c, who), /own phone/);
    await start(c, megan);
    await assert.rejects(start(c, stuart), /not yours/);
    await assert.rejects(put(c, stuart), /row-level security/);
    await assert.rejects(put(c, megan, 'uploads/other.heic'), /row-level security/);
    await assert.rejects(put(c, megan, 'originals/x.heic'), /row-level security/);
    await put(c, megan);
    await assert.rejects(stored(c, stuart), /not yours/);
    await assert.rejects(undo(c, stuart), /not yours/);
    await assert.rejects(start(c, megan, ID.replace(/1/g, '2'), 'mov'), /not a photo/);
  }));

  test('a phone reads its own person\'s rows, writes none, and nobody reads a stored file', () => withRollback(async (c) => {
    await homes(c); await start(c, megan); await put(c, megan);
    const n = async (who, sql) => (await as(c, who, sql)).rowCount;
    assert.equal(await n(megan, 'select 1 from frame_uploads'), 1);
    for (const who of [stuart, emulator, guest]) assert.equal(await n(who, 'select 1 from frame_uploads'), 0);
    assert.equal(await n(megan, "update frame_uploads set status = 'added'"), 0);
    assert.equal(await n(megan, 'select 1 from storage.objects'), 0);
    assert.equal(await n(megan, 'select 1 from frame_media_looks'), 0);
  }));

  test('one the phone gave up on is taken up again by Retry', () => withRollback(async (c) => {
    await homes(c); await start(c, megan);
    await as(c, megan, "select frame_upload_failed($1, 'offline')", [ID]);
    assert.deepEqual([(await row(c)).status, (await row(c)).error], ['failed', 'offline']);
    await put(c, megan);
    assert.equal((await stored(c, megan)).rows[0].status, 'waiting');
    await as(c, megan, "select frame_upload_failed($1, 'late')", [ID]);
    assert.equal((await row(c)).status, 'waiting', 'a late give-up does not stop one handed over');
  }));

  test('undoing an added photo takes it and its holiday versions off every screen', () => withRollback(async (c) => {
    await added(c);
    assert.equal((await undo(c, megan)).rows[0].status, 'undone');
    const { rows: [m] } = await c.query('select status, removed_by from frame_media');
    assert.deepEqual(m, { status: 'removed', removed_by: 'upload:p-megan' });
    assert.equal((await c.query('select status from frame_holiday_media')).rows[0].status, 'removed');
    const sent = await c.query("select payload->>'guid' g from realtime.messages where event = 'removed'");
    assert.ok(sent.rows.some((r) => r.g === 'import-abc'));
  }));

  test("undo never takes off a photo of the thread, nor one the archive already had", () => withRollback(async (c) => {
    await added(c, 'thread-1');
    await undo(c, megan);
    assert.equal((await c.query('select status from frame_media')).rows[0].status, 'ready');
    await c.query("update frame_uploads set status = 'duplicate', attachment_guid = 'thread-1'");
    assert.equal((await undo(c, megan)).rows[0].status, 'duplicate');
  }));

  test('one undone while the Mac was on it is taken off when the Mac is done, by the Mac alone', () => withRollback(async (c) => {
    await added(c);
    await c.query("update frame_uploads set status = 'working'");
    await undo(c, megan);
    assert.equal((await c.query('select status from frame_media')).rows[0].status, 'ready');
    await assert.rejects(as(c, megan, 'select frame_upload_undone($1)', [ID]), /not the watcher/);
    await as(c, mac, 'select frame_upload_undone($1)', [ID]);
    assert.equal((await c.query('select status from frame_media')).rows[0].status, 'removed');
  }));

  test('a photo later screened out or deleted by the admin says so on its upload', () => withRollback(async (c) => {
    await added(c);
    await c.query("update frame_media set status = 'excluded', error = 'a receipt'");
    assert.deepEqual([(await row(c)).status, (await row(c)).error], ['refused', 'a receipt']);
    await c.query("update frame_media set status = 'ready'");
    await c.query("update frame_uploads set status = 'added'");
    await c.query("update frame_media set status = 'removed'");
    assert.equal((await row(c)).status, 'undone');
  }));

  test("the rented Mac's sign-in claims rows, keeps looks and clears only the staged files", () => withRollback(async (c) => {
    await added(c);
    await c.query("insert into storage.objects (bucket_id, name) values ('non-local-frame', 'originals/a.heic')");
    assert.equal((await as(c, mac, "update frame_uploads set claimed_by = 'mac-rented'")).rowCount, 1);
    assert.equal((await as(c, mac, "insert into frame_media_looks values ('import-abc', 'ff')")).rowCount, 1);
    await as(c, mac, 'delete from storage.objects');
    assert.deepEqual((await c.query('select name from storage.objects')).rows, [{ name: 'originals/a.heic' }]);
  }));
});
