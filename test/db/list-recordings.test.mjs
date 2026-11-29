// Removing a recording from a list item (migration 00228): it moves to removed_recordings with its
// removal time, comes back in its original place, and the purge's forget step drops only what it names.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const ID = '00000000-0000-4000-8000-000000000001';
const rec = (n, at) => ({ path: `${ID}/${n}.m4a`, dur: 3, at, type: 'audio/mp4' });
const A = rec('a', '2026-11-29T10:28:45'), B = rec('b', '2026-11-29T10:29:39'), C = rec('c', '2026-11-29T10:31:00');

async function item(c, recordings) {
  await c.query("insert into lists (id, name, created) values ('t_rec', 't_rec', '2026-11-29T10:00:00')");
  await c.query(`insert into list_items (id, list_id, text, recordings, created, updated)
                 values ($1, 't_rec', 'song', $2, '2026-11-29T10:00:00', '2026-11-29T10:00:00')`, [ID, JSON.stringify(recordings)]);
}
const row = async (c) => (await c.query('select recordings, removed_recordings from list_items where id = $1', [ID])).rows[0];
const paths = (rs) => rs.map((r) => r.path.split('/').pop());

describe('list recordings: remove and restore', () => {
  test('detach moves one recording to removed_recordings, stamped', () => withRollback(async (c) => {
    await item(c, [A, B, C]);
    const out = (await c.query("select detach_list_recording($1, $2, '2026-11-29T11:00:00', '2026-11-29T11:00:00') r", [ID, B.path])).rows[0].r;
    assert.equal(out.removed_at, '2026-11-29T11:00:00');
    const r = await row(c);
    assert.deepEqual(paths(r.recordings), ['a.m4a', 'c.m4a']);
    assert.deepEqual(paths(r.removed_recordings), ['b.m4a']);
  }));

  test('detach of a recording not on the item changes nothing', () => withRollback(async (c) => {
    await item(c, [A]);
    const out = (await c.query("select detach_list_recording($1, 'nope', 'x', 'x') r", [ID])).rows[0].r;
    assert.equal(out, null);
    assert.deepEqual(paths((await row(c)).recordings), ['a.m4a']);
  }));

  test('restore puts it back in its original place, without removed_at', () => withRollback(async (c) => {
    await item(c, [A, B, C]);
    await c.query("select detach_list_recording($1, $2, 't', 't')", [ID, A.path]);
    const out = (await c.query("select restore_list_recording($1, $2, 't') r", [ID, A.path])).rows[0].r;
    assert.deepEqual(paths(out), ['a.m4a', 'b.m4a', 'c.m4a']);
    assert.equal(out[0].removed_at, undefined);
    assert.deepEqual((await row(c)).removed_recordings, []);
  }));

  test('forget drops only the named removed recordings', () => withRollback(async (c) => {
    await item(c, [A, B, C]);
    await c.query("select detach_list_recording($1, $2, 't', 't')", [ID, A.path]);
    await c.query("select detach_list_recording($1, $2, 't', 't')", [ID, B.path]);
    await c.query('select forget_list_recordings($1)', [[A.path]]);
    const r = await row(c);
    assert.deepEqual(paths(r.removed_recordings), ['b.m4a']);
    assert.deepEqual(paths(r.recordings), ['c.m4a']);
  }));
});
