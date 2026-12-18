// A photo or holiday version deleted takes its strokes with it (migrations 00329, 00363).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const stroke = (c, guid) => c.query(`insert into frame_strokes (attachment_guid, author, tool, color, size, points)
  values ($1, gen_random_uuid(), 'crayon', '#ff0000', 0.01, '[]'::jsonb)`, [guid]);
const strokes = async (c, guid) =>
  (await c.query('select count(*)::int as n from frame_strokes where attachment_guid = $1', [guid])).rows[0].n;

test('deleting a photo or a version deletes its strokes and nothing else', () => withRollback(async (c) => {
  for (const g of ['p0', 'p1']) {
    await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path)
                   values ($1, $1, now() - interval '1 day', 'test', 'ready', 'x.jpg')`, [g]);
  }
  await c.query(`insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, status)
                 values ('v0', 'p1', 'Test', 'cartoon', 'x', 'y', 'ready')`);
  for (const g of ['p0', 'p1', 'v0']) await stroke(c, g);
  await c.query(`delete from frame_holiday_media where guid = 'v0'`);
  assert.deepEqual([await strokes(c, 'p0'), await strokes(c, 'p1'), await strokes(c, 'v0')], [1, 1, 0]);
  await c.query(`delete from frame_media where attachment_guid = 'p0'`);
  assert.deepEqual([await strokes(c, 'p0'), await strokes(c, 'p1')], [0, 1]);
}));
