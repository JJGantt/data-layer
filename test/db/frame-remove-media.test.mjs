// Delete photo on the admin frame (migrations 00291, 00359): frame_remove_media takes a photo and every holiday
// version of it off; only an admin frame may call it.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const admin = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'pi-nash', admin: 'true' } };
const plain = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'pi-nash' } };

const as = async (c, claims, sql, args) => {
  await c.query('savepoint s');
  await c.query('set local role authenticated');
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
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

async function seed(c) {
  await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path)
                 values ('a-1', 'm1', now(), 'test', 'ready', '2026/12/a.jpg'),
                        ('a-2', 'm2', now(), 'test', 'ready', '2026/12/b.jpg')`);
  await c.query(`insert into frame_holiday_media (guid, source_guid, style, storage_path, portrait_path)
                 values ('h-1', 'a-1', 'cartoon', 'h/1.jpg', 'h/1p.jpg'),
                        ('h-2', 'a-2', 'cartoon', 'h/2.jpg', 'h/2p.jpg')`);
}

describe('frame_remove_media', () => {
  test('an admin frame removes the photo and its holiday versions, and nothing else', () => withRollback(async (c) => {
    await seed(c);
    const { rows } = await as(c, admin, 'select public.frame_remove_media($1) r', ['a-1']);
    assert.equal(rows[0].r, true);
    const media = await c.query('select attachment_guid, status, removed_by from frame_media order by 1');
    assert.deepEqual(media.rows, [{ attachment_guid: 'a-1', status: 'removed', removed_by: 'pi-nash' },
      { attachment_guid: 'a-2', status: 'ready', removed_by: null }]);
    const versions = await c.query('select guid, status from frame_holiday_media order by 1');
    assert.deepEqual(versions.rows, [{ guid: 'h-1', status: 'removed' }, { guid: 'h-2', status: 'ready' }]);
  }));

  test('a photo already removed or unknown answers false', () => withRollback(async (c) => {
    await seed(c);
    await as(c, admin, 'select public.frame_remove_media($1)', ['a-1']);
    assert.equal((await as(c, admin, 'select public.frame_remove_media($1) r', ['a-1'])).rows[0].r, false);
    assert.equal((await as(c, admin, 'select public.frame_remove_media($1) r', ['nope'])).rows[0].r, false);
  }));

  test('a frame that is not an admin is refused', () => withRollback(async (c) => {
    await seed(c);
    await assert.rejects(as(c, plain, 'select public.frame_remove_media($1)', ['a-1']), /not an admin frame/);
  }));
});
