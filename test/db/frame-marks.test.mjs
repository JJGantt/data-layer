// How long an interaction holds a picture (migrations 00381 to 00394, non-local-frame docs/software.md § What is live,
// rules 4 and 5): a stroke, a reaction or a thread tapback holds a new photo an hour after itself and a picture of the
// rotation 30 minutes, a new photo's own hold is never shortened or started over by one, and one taken back takes back the time it added.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const HOUR = 3600, HALF = 1800;

// A new photo whose own hour began `ago` seconds before now, still held.
async function newPhoto(c, ago) {
  await c.query(`update frame_clock set arrival_hold_s = 3600, draw_hold_s = 1800, react_hold_s = 1800, text_hold_s = 1800, live_mark_hold_s = 3600,
                   slot_s = 1200, fake_date = null where id`);
  await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, claimed_at, status, storage_path)
                 values ('p', 'post', now() - make_interval(secs => $1), 'test', now() - make_interval(secs => $1), 'ready', 'x.jpg')`, [ago]);
  await c.query('delete from frame_display');
  await c.query(`insert into frame_display (id, guid, kind, slot, updated_by) values (true, 'p', 'arrival', 1, gen_random_uuid())`);
  await c.query(`select set_config('frame.mark', '1', true)`);
  await c.query(`update frame_display set began_at = now() - make_interval(secs => $1),
                   expires_at = frame_slot_ceil(now() + make_interval(secs => $2))`, [ago, HOUR - ago]);
  await c.query(`select set_config('frame.mark', '', true)`);
}
const end = async (c) => (await c.query('select expires_at from frame_display')).rows[0].expires_at.getTime();
const after = async (c, secs) =>
  (await c.query('select frame_slot_ceil(now() + make_interval(secs => $1)) as t', [secs])).rows[0].t.getTime();

const MARKS = {
  stroke: [`insert into frame_strokes (attachment_guid, author, tool, color, size, points)
              values ('p', gen_random_uuid(), 'crayon', '#ff0000', 0.01, '[]'::jsonb)`, 'delete from frame_strokes'],
  reaction: [`insert into frame_reactions (attachment_guid, kind, x, y, author)
                values ('p', 'heart', 0.5, 0.5, gen_random_uuid())`, 'delete from frame_reactions'],
  tapback: [`insert into frame_messages (guid, sent_at, kind, reaction, post_guid, claimed_by)
               values ('t', now(), 'reaction', 'love', 'post', 'test')`, `delete from frame_messages where guid = 't'`],
};

for (const [name, [make, undo]] of Object.entries(MARKS)) {
  describe(`a ${name} on a new photo`, () => {
    test('never shortens a longer hold', () => withRollback(async (c) => {
      await newPhoto(c, -600);
      await c.query(make);
      assert.equal(await end(c), await after(c, HOUR + 600));
    }));

    test('keeps it up an hour after itself, and taken back gives that back', () => withRollback(async (c) => {
      await newPhoto(c, 3000);
      await c.query(make);
      assert.equal(await end(c), await after(c, HOUR));
      await c.query(undo);
      // What is left is the photo's own hour, or one slot more when that is later (frame_unmark natural_end).
      const { rows } = await c.query('select frame_slot_ceil(now() + make_interval(secs => p.slot_s / 2.0)) as t from frame_slot_pick(now()) p');
      assert.equal(await end(c), Math.max(await after(c, HOUR - 3000), rows[0]?.t?.getTime() ?? 0));
    }));
  });
}

test('a stroke or a reaction on a picture of the rotation holds it 30 minutes', () => withRollback(async (c) => {
  for (const name of ['stroke', 'reaction']) {
    await c.query('savepoint s');
    await newPhoto(c, 99999);
    await c.query(`update frame_display set kind = 'swipe'`);
    await c.query(MARKS[name][0]);
    const d = (await c.query('select mark from frame_display')).rows[0];
    assert.equal(d.mark, true, name);
    // In holiday mode it ends as the photo day turns, 4 AM Eastern, at the latest.
    const { rows } = await c.query(`select ((public.frame_day(now()) + 1)::timestamp + interval '4 hours') at time zone 'America/New_York' as t,
                                      (select p.holiday from frame_slot_pick(now()) p) as holiday`);
    const want = await after(c, HALF);
    assert.equal(await end(c), rows[0].holiday ? Math.min(want, rows[0].t.getTime()) : want, name);
    await c.query('rollback to savepoint s');
  }
}));

test('a text on a new photo keeps it up 30 minutes after itself', () => withRollback(async (c) => {
  await newPhoto(c, 3000);
  await c.query(`insert into frame_messages (guid, sent_at, kind, text, claimed_by) values ('x', now(), 'text', 'hi', 'test')`);
  assert.equal(await end(c), await after(c, HALF));
}));

// Anyone's interaction with a new photo keeps it as sent to the end of its hold (00398).
const display = async (c) => (await c.query(`select version, as_sent, pinned_until = expires_at as whole from frame_display`)).rows[0];
const styled = (c) => c.query(`insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, status)
  values ('pv', 'p', (select case when to_char(frame_day(now()), 'MM-DD') = '12-25' then 'Christmas' else to_char(frame_day(now()), 'MM-DD') end),
          'realistic', 'v.jpg', 'vp.jpg', 'ready')`);
// The hold, and the picture marked with it, made to end `secs` from now.
async function runTo(c, secs) {
  await c.query(`select set_config('frame.mark', '1', true)`);
  await c.query(`update frame_display set expires_at = now() + make_interval(secs => $1),
                   pinned_until = case when version is null then null else now() + make_interval(secs => $1) end`, [secs]);
  await c.query(`select set_config('frame.mark', '', true)`);
}
const TEXT = `insert into frame_messages (guid, sent_at, kind, text, claimed_by) values ('x', now(), 'text', 'hi', 'test')`;

describe('a new photo interacted with stays as sent', () => {
  for (const name of ['stroke', 'reaction'])
    test(`a ${name} holds the picture marked to the hold's end`, () => withRollback(async (c) => {
      await newPhoto(c, -600);
      await c.query(MARKS[name][0]);
      assert.deepEqual(await display(c), { version: 'p', as_sent: false, whole: true });
    }));

  for (const [name, make] of [['tapback', MARKS.tapback[0]], ['text', TEXT]]) {
    test(`a ${name} in the thread keeps it, even when the hold is already longer`, () => withRollback(async (c) => {
      await newPhoto(c, 60);
      await runTo(c, 2 * HOUR);
      await c.query(make);
      const d = await display(c);
      assert.equal(d.as_sent, true);
      assert.equal(d.version, null);
      // The version coming in, and a device landing on the photo, leave it as sent.
      await styled(c);
      await c.query(`update frame_display set guid = 'p', kind = 'resume'`);
      assert.equal((await display(c)).as_sent, true);
    }));

    test(`a ${name} after the version is up leaves the version up`, () => withRollback(async (c) => {
      await newPhoto(c, 3000);
      await styled(c);
      await c.query(make);
      assert.equal((await display(c)).as_sent, false);
    }));

    test(`a ${name} after a mark keeps the picture marked to the new end`, () => withRollback(async (c) => {
      await newPhoto(c, 60);
      await c.query(MARKS.stroke[0]);
      await runTo(c, 300);
      const was = await end(c);
      await c.query(make);
      const d = await display(c);
      assert.ok(await end(c) > was, 'the hold ran on');
      assert.deepEqual([d.version, d.whole], ['p', true]);
    }));
  }

  test('taken back, nothing keeps it any more', () => withRollback(async (c) => {
    await newPhoto(c, 60);
    await c.query(MARKS.tapback[0]);
    assert.equal((await display(c)).as_sent, true);
    await c.query(MARKS.tapback[1]);
    assert.equal((await display(c)).as_sent, false);
  }));

  test('one of two marks taken back, the other still keeps it', () => withRollback(async (c) => {
    await newPhoto(c, 60);
    await c.query(MARKS.stroke[0]);
    await c.query(MARKS.reaction[0]);
    await c.query(MARKS.stroke[1]);
    assert.deepEqual(await display(c), { version: 'p', as_sent: false, whole: true });
  }));

  test('the next new photo starts afresh', () => withRollback(async (c) => {
    await newPhoto(c, 60);
    await c.query(MARKS.tapback[0]);
    assert.equal((await display(c)).as_sent, true);
    await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, claimed_at, status, storage_path)
                   values ('q', 'post2', now(), 'test', now(), 'ready', 'q.jpg')`);
    await c.query(`update frame_display set guid = 'q', kind = 'arrival'`);
    assert.equal((await display(c)).as_sent, false);
  }));
});

describe('a tapback in the thread on a photo no longer on screen', () => {
  const TAP = (guid, photo, ago = 0) => `insert into frame_messages (guid, sent_at, kind, reaction, post_guid, attachment_guid, claimed_by)
    values ('${guid}', now() - interval '${ago} seconds', 'reaction', 'loved', 'post', ${photo ? `'${photo}'` : 'null'}, 'test')`;
  // 'p' and 'p2', one message, both off the screen: the rotation is on another photo.
  async function offScreen(c) {
    await newPhoto(c, 99999);
    await c.query(`insert into frame_media (attachment_guid, message_guid, message_part, sent_at, claimed_by, claimed_at, status, storage_path) values
      ('p2', 'post', 1, now() - interval '99999 seconds', 'test', now() - interval '99999 seconds', 'ready', 'y.jpg'),
      ('other', 'post2', 0, now() - interval '200000 seconds', 'test', now() - interval '200000 seconds', 'ready', 'z.jpg')`);
    await c.query(`update frame_media set message_part = 0 where attachment_guid = 'p'`);
    await c.query(`update frame_display set kind = 'slot', guid = 'other', expires_at = null`);
  }
  const row = async (c) => (await c.query('select guid, kind, version, mark, expires_at > now() as live from frame_display')).rows[0];
  const until = async (c, secs) => {       // in holiday mode a mark ends as the photo day turns at the latest
    const { rows } = await c.query(`select ((frame_day(now()) + 1)::timestamp + interval '4 hours') at time zone 'America/New_York' as t,
                                      (select p.holiday from frame_slot_pick(now()) p) as holiday`);
    const want = await after(c, secs);
    return rows[0].holiday ? Math.min(want, rows[0].t.getTime()) : want;
  };

  test('brings back the photo tapped, as sent, for 30 minutes', () => withRollback(async (c) => {
    await offScreen(c);
    await c.query(TAP('t', 'p2'));
    const d = await row(c);
    assert.deepEqual([d.kind, d.version, d.mark, d.live], ['resume', 'p2', true, true]);
    assert.equal(await end(c), await until(c, HALF));
  }));

  test('one naming no photo brings back the first of its message', () => withRollback(async (c) => {
    await offScreen(c);
    await c.query(TAP('t', null));
    assert.equal((await row(c)).version, 'p');
  }));

  test('a text, a tapback read late and one on a photo taken off bring nothing back', () => withRollback(async (c) => {
    await offScreen(c);
    await c.query(TEXT);
    await c.query(TAP('late', 'p', HALF + 60));
    await c.query(`update frame_media set status = 'removed' where attachment_guid = 'p'`);
    await c.query(TAP('gone', 'p'));
    assert.equal((await row(c)).kind, 'slot');
  }));

  test('never takes the screen from a new photo or from a picture marked first', () => withRollback(async (c) => {
    await offScreen(c);
    await c.query(TAP('t', 'p'));
    await c.query(`insert into frame_messages (guid, sent_at, kind, reaction, post_guid, attachment_guid, claimed_by)
                   values ('t2', now(), 'reaction', 'loved', 'post2', 'other', 'test')`);
    assert.equal((await row(c)).version, 'p');
    await c.query('delete from frame_display');
    await c.query(`insert into frame_display (id, guid, kind, slot, updated_by) values (true, 'other', 'arrival', 1, gen_random_uuid())`);
    await c.query(TAP('t3', 'p'));
    const d = await row(c);
    assert.deepEqual([d.guid, d.mark], ['other', false]);
  }));

  test('on the version a mark holds, it runs the hold on and leaves that version up', () => withRollback(async (c) => {
    await offScreen(c);
    await styled(c);
    await c.query(`select frame_mark((select guid from frame_holiday_media where source_guid = 'p' limit 1), 60)`);
    const held = (await row(c)).version;
    assert.notEqual(held, 'p');
    await c.query(TAP('t', 'p'));
    assert.equal((await row(c)).version, held);
    assert.equal(await end(c), await until(c, HALF));
  }));

  test('taken back, it gives its time back; one of two leaves the other', () => withRollback(async (c) => {
    await offScreen(c);
    await c.query(TAP('t', 'p'));
    await c.query(TAP('t2', 'p'));
    const full = await end(c);
    await c.query(`delete from frame_messages where guid = 't2'`);
    assert.equal(await end(c), full);
    await c.query(`delete from frame_messages where guid = 't'`);
    const { rows } = await c.query('select frame_slot_ceil(now() + make_interval(secs => p.slot_s / 2.0)) as t from frame_slot_pick(now()) p');
    assert.equal(await end(c), Math.min(full, rows[0].t.getTime()));
  }));
});
