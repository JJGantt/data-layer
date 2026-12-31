// The arrival hold kept by the database (migration 00362, non-local-frame docs/software.md § A message arriving): the
// back end writes the hold when the newest message's first photo is ready to show, and sets the end of every arrival
// or resume written. frame_display and frame_clock are single live rows, so every test runs in a rolled-back
// transaction against the disposable test database and sets the clock it needs itself.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const BACKEND = '00000000-0000-0000-0000-000000000000';
const DEVICE = '11111111-1111-1111-1111-111111111111';
const BOX = '{"x":0,"y":0,"w":1,"h":1}';

async function clock(c, { hold = 600, slot = 1800, holiday = 300, fake = null } = {}) {
  await c.query('update frame_clock set arrival_hold_s = $1, slot_s = $2, holiday_slot_s = $3, fake_date = $4 where id',
    [hold, slot, holiday, fake]);
  await c.query('delete from frame_display');
}

// A photo of message `msg`, sent `ago` seconds before now; ready with its crop unless told otherwise.
async function photo(c, guid, { msg = guid, ago = 0, status = 'ready', box = BOX, kind = 'photo', undated = false,
  claimedAgo = ago } = {}) {
  await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, claimed_at, status,
                   storage_path, fill_box, kind, undated)
                 values ($1, $2, now() - make_interval(secs => $3), 'test', now() - make_interval(secs => $4), $5,
                   'x.jpg', $6::jsonb, $7, $8)`,
    [guid, msg, ago, claimedAgo, status, box, kind, undated]);
}

const display = async (c) => (await c.query('select * from frame_display')).rows[0];

// What frame_hold_until(now()) must give: the hold, then on to the next multiple of the slot since the epoch.
async function holdEnd(c, holdS, slotS) {
  const { rows } = await c.query('select floor(extract(epoch from now()) * 1000)::float8 as ms');
  const ms = Number(rows[0].ms);
  return Math.ceil((ms + holdS * 1000) / (slotS * 1000)) * slotS * 1000;
}

async function deviceWrite(c, guid, kind = 'resume') {
  await c.query(`insert into frame_display (id, guid, kind, slot, updated_by) values (true, $1, $2, 1, $3)
                 on conflict (id) do update set guid = excluded.guid, kind = excluded.kind, updated_by = excluded.updated_by`,
    [guid, kind, DEVICE]);
}

describe('frame_media_hold: the back end writes the hold', () => {
  test('the newest message first ready photo starts a hold, written as the back end', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a');
    const d = await display(c);
    assert.equal(d.guid, 'a');
    assert.equal(d.kind, 'arrival');
    assert.equal(d.updated_by, BACKEND);
    assert.equal(d.expires_at.getTime(), await holdEnd(c, 600, 1800));
  }));

  test('a photo starts it only once its crop is written; a video once ready', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a', { box: null });
    assert.equal(await display(c), undefined);
    await c.query(`update frame_media set fill_box = $1::jsonb where attachment_guid = 'a'`, [BOX]);
    assert.equal((await display(c)).guid, 'a');

    await c.query('delete from frame_display');
    await photo(c, 'v', { ago: -1, kind: 'video', box: null, status: 'processing' });
    assert.equal(await display(c), undefined);
    await c.query(`update frame_media set status = 'ready' where attachment_guid = 'v'`);
    assert.equal((await display(c)).guid, 'v');
  }));

  test('a photo already showable does not start it again', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a');
    await deviceWrite(c, 'a', 'swipe');
    await c.query(`update frame_media set fill_box = '{"x":0.1,"y":0,"w":0.9,"h":1}'::jsonb where attachment_guid = 'a'`);
    assert.equal((await display(c)).kind, 'swipe');
  }));

  test('an old claim, an undated photo or a photo not the newest is no arrival', () => withRollback(async (c) => {
    await clock(c, { hold: 600 });
    await photo(c, 'old', { ago: 5000, claimedAgo: 601 });
    assert.equal(await display(c), undefined);
    await photo(c, 'undated', { undated: true });
    assert.equal(await display(c), undefined);
    await photo(c, 'newest', { ago: 10 });
    assert.equal((await display(c)).guid, 'newest');
    await c.query('delete from frame_display');
    await photo(c, 'older', { ago: 20 });
    assert.equal(await display(c), undefined);
    // An undated photo is not "newer": a dated photo sent before it still arrives.
    await c.query('delete from frame_media');
    await photo(c, 'u2', { undated: true, ago: 0 });
    await photo(c, 'd2', { ago: 5 });
    assert.equal((await display(c)).guid, 'd2');
  }));

  test('a later photo of the message held leaves the hold on the first', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a1', { msg: 'm' });
    const first = await display(c);
    await photo(c, 'a2', { msg: 'm' });
    const after = await display(c);
    assert.equal(after.guid, 'a1');
    assert.equal(after.expires_at.getTime(), first.expires_at.getTime());
    // One message's photos can also be matched by sent_at alone (no message guid in common).
    await c.query('delete from frame_media'); await c.query('delete from frame_display');
    await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path, fill_box)
                   values ('s1', 'x1', now(), 'test', 'ready', 'x.jpg', $1::jsonb),
                          ('s2', 'x2', now(), 'test', 'ready', 'x.jpg', $1::jsonb)`, [BOX]);
    assert.equal((await display(c)).guid, 's1');
  }));

  test('a new message takes over a running hold; an expired hold on the same message is restarted', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a', { ago: 30 });
    await photo(c, 'b', { ago: 0 });
    assert.equal((await display(c)).guid, 'b');
    // The hold on b runs out; b's message gets another photo: that is a new hold on it.
    await c.query('alter table frame_display disable trigger frame_display_zhold');
    await c.query(`update frame_display set expires_at = now() - interval '1 second'`);
    await c.query('alter table frame_display enable trigger frame_display_zhold');
    await photo(c, 'b2', { msg: 'b' });
    const d = await display(c);
    assert.equal(d.guid, 'b2');
    assert.equal(d.expires_at.getTime(), await holdEnd(c, 600, 1800));
  }));
});

describe('frame_display_hold: the end of every hold is the database', () => {
  test('a device arrival or resume on the message held keeps its end', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a1', { msg: 'm' });
    await photo(c, 'a2', { msg: 'm', box: null });
    await c.query('alter table frame_display disable trigger frame_display_zhold');
    await c.query(`update frame_display set expires_at = now() + interval '7 minutes'`);
    await c.query('alter table frame_display enable trigger frame_display_zhold');
    const kept = (await display(c)).expires_at.getTime();
    await deviceWrite(c, 'a2', 'resume');
    let d = await display(c);
    assert.equal(d.guid, 'a2');
    assert.equal(d.updated_by, DEVICE);
    assert.equal(d.expires_at.getTime(), kept);
    await deviceWrite(c, 'a1', 'arrival');
    assert.equal((await display(c)).expires_at.getTime(), kept);
  }));

  test('a live hold is replaced by a new photo and never by a resume; one after a swipe gets a fresh end', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a', { ago: 30, box: null });
    await photo(c, 'b', { box: null });
    await deviceWrite(c, 'a', 'arrival');
    await c.query('alter table frame_display disable trigger frame_display_zhold');
    await c.query(`update frame_display set expires_at = now() + interval '7 minutes'`);
    await c.query('alter table frame_display enable trigger frame_display_zhold');
    const running = await display(c);
    await deviceWrite(c, 'b', 'resume');
    assert.deepEqual(await display(c), running, 'a resume of another picture leaves the hold');
    await deviceWrite(c, 'b', 'arrival');
    assert.equal((await display(c)).guid, 'b');
    const fresh = await holdEnd(c, 600, 1800);
    assert.equal((await display(c)).expires_at.getTime(), fresh);

    await deviceWrite(c, 'b', 'swipe');
    // A swipe stands for the rest of its slot (frame_display_zslot), not for the hold.
    const { rows } = await c.query(`select ((floor(extract(epoch from now()) / 1800) + 1) * 1800000)::float8 as ms`);
    assert.equal((await display(c)).expires_at.getTime(), Number(rows[0].ms));
    await deviceWrite(c, 'b', 'resume');
    assert.equal((await display(c)).expires_at.getTime(), fresh);
  }));
});

describe('frame_hold_until', () => {
  const until = async (c) => (await c.query('select frame_hold_until(now()) as t')).rows[0].t.getTime();

  test('the hold, rounded up to the next photo slot boundary', () => withRollback(async (c) => {
    await clock(c, { hold: 600, slot: 1800 });
    assert.equal(await until(c), await holdEnd(c, 600, 1800));
    await clock(c, { hold: 86400, slot: 3600 });
    assert.equal(await until(c), await holdEnd(c, 86400, 3600));
    // A boundary exactly at the hold's end is not pushed a whole slot on.
    await clock(c, { hold: 600, slot: 1800 });
    const t = (await c.query(`select frame_hold_until('2026-12-18T00:50:00Z') as t`)).rows[0].t;
    assert.equal(t.toISOString(), '2026-12-18T01:00:00.000Z');
  }));

  test('the holiday slot when the frames date has ready versions', () => withRollback(async (c) => {
    await photo(c, 'src', { ago: 99999, claimedAgo: 99999 });
    const ver = (g, holiday, status = 'ready') => c.query(
      `insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, status)
       values ($1, 'src', $2, 'cartoon', 'x', 'y', $3)`, [g, holiday, status]);

    // Christmas Day is named 'Christmas'.
    await clock(c, { hold: 600, slot: 1800, holiday: 600, fake: '2026-12-25' });
    assert.equal(await until(c), await holdEnd(c, 600, 1800));
    await ver('xmas', 'Christmas');
    assert.equal(await until(c), await holdEnd(c, 600, 600));

    // Any other day by its month and day; removed versions do not count.
    await clock(c, { hold: 600, slot: 1800, holiday: 600, fake: '2027-07-04' });
    await ver('july', '07-04', 'removed');
    assert.equal(await until(c), await holdEnd(c, 600, 1800));
    await ver('july2', '07-04');
    assert.equal(await until(c), await holdEnd(c, 600, 600));

    // No fake date: today in New York, which may be one of the holidays above.
    await c.query('delete from frame_holiday_media');
    await clock(c, { hold: 600, slot: 1800, holiday: 600 });
    const { rows } = await c.query(`select case when to_char(d, 'MM-DD') = '12-25' then 'Christmas'
                                       else to_char(d, 'MM-DD') end as name
                                     from (select public.frame_day(now()) as d) x`);
    assert.equal(await until(c), await holdEnd(c, 600, 1800));
    await ver('today', rows[0].name);
    assert.equal(await until(c), await holdEnd(c, 600, 600));
  }));

  test('the arrival hold may be 60 s to 24 h', () => withRollback(async (c) => {
    await c.query('update frame_clock set arrival_hold_s = 86400 where id');
    await c.query('update frame_clock set arrival_hold_s = 60 where id');
    for (const bad of [59, 86401]) {
      await c.query('savepoint s');
      await assert.rejects(c.query('update frame_clock set arrival_hold_s = $1 where id', [bad]), /check/);
      await c.query('rollback to savepoint s');
    }
  }));
});

describe('frame_media_removed_let_go: a photo the devices drop lets its hold go', () => {
  const held = async (c) => {
    await clock(c);
    await photo(c, 'old', { ago: 7200, claimedAgo: 7200 });
    await photo(c, 'a');
    assert.equal((await display(c)).guid, 'a');
  };
  const mark = async (c, guid, status) => {
    await c.query('update frame_media set status = $2 where attachment_guid = $1', [guid, status]);
    await c.query('set constraints all immediate');       // the trigger waits for the commit
  };

  for (const status of ['removed', 'excluded']) {
    test(`${status} while held: the row is released to a photo still shown`, () => withRollback(async (c) => {
      await held(c);
      await mark(c, 'a', status);
      const d = await display(c);
      assert.deepEqual([d.kind, d.guid], ['release', 'old']);
    }));

    test(`${status} on a photo not held leaves the hold`, () => withRollback(async (c) => {
      await held(c);
      await mark(c, 'old', status);
      const d = await display(c);
      assert.deepEqual([d.kind, d.guid], ['arrival', 'a']);
    }));
  }
});
