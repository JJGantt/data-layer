// The order the frames play a holiday's versions in (migration 00323, non-local-frame docs/holidays.md § The play
// order): every ready version once per round; the same original photo never back to back and spaced first, then
// the same style, then roles and named people; what already played and the version on screen are kept on a change.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const SLOT = 300;
const at = (slot) => new Date(slot * SLOT * 1000).toISOString();

// The function tests call frame_holiday_reorder at chosen moments, so the triggers (which call it at the real time)
// are switched off for them; the trigger test switches them back on.
async function photos(c, n, triggers = false) {
  if (!triggers) {
    for (const t of ['insert', 'update', 'delete']) {
      await c.query(`alter table frame_holiday_media disable trigger frame_holiday_order_${t}`);
    }
  }
  for (let i = 0; i < n; i++) {
    await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path)
                   values ($1, $1, now(), 'test', 'ready', 'x.jpg')`, [`p${i}`]);
  }
}

async function version(c, guid, source, casting, holiday = 'Test') {
  await c.query(`insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, status, casting)
                 values ($1, $2, $3, 'cartoon', 'x', 'y', 'ready', $4)`, [guid, source, holiday, casting]);
}

const style = (s) => ({ treatment: s, cast: [], pets: [] });
const figures = (...roles) => ({ treatment: 'christmas_figures', pets: [],
  cast: roles.map((r) => ({ role: r, who: 'someone', named: false })) });

async function order(c, slot, holiday = 'Test') {
  await c.query('select frame_holiday_reorder($1, $2)', [holiday, at(slot)]);
  return (await c.query('select * from frame_holiday_order where holiday = $1', [holiday])).rows[0];
}

async function sources(c) {
  const { rows } = await c.query('select guid, source_guid, casting from frame_holiday_media');
  return new Map(rows.map((r) => [r.guid, r]));
}

describe('frame_holiday_order', () => {
  test('every ready version plays once in each round', () => withRollback(async (c) => {
    await photos(c, 6);
    for (let i = 0; i < 6; i++) await version(c, `v${i}`, `p${i}`, style(`s${i % 3}`));
    const o = await order(c, 1000);
    assert.equal(o.start_slot, '1000');
    // A day of 300 s slots is 288; six versions a round makes 48 rounds.
    assert.equal(o.round_starts.length, 48);
    assert.equal(o.guids.length, 288);
    for (const s of o.round_starts) assert.deepEqual(o.guids.slice(s - 1, s + 5).sort(), ['v0', 'v1', 'v2', 'v3', 'v4', 'v5']);
  }));

  test('versions of one original photo are spaced first, never back to back', () => withRollback(async (c) => {
    await photos(c, 3);
    // Three versions each of p0 and p1, one of p2, all in one style: only the photo can tell them apart.
    let n = 0;
    for (const p of ['p0', 'p0', 'p0', 'p1', 'p1', 'p1', 'p2']) await version(c, `v${n++}`, p, style('watercolor'));
    const o = await order(c, 1000);
    const src = await sources(c);
    const seq = o.guids.map((g) => src.get(g).source_guid);
    for (let i = 1; i < seq.length; i++) assert.notEqual(seq[i], seq[i - 1], `back to back at ${i}: ${seq}`);
  }));

  test('the same original photo outranks the same style', () => withRollback(async (c) => {
    await photos(c, 2);
    // a1 shares a1's photo with a0; b0 shares a0's style. After a0, b0 (same style) must come before a1 (same photo).
    await version(c, 'a0', 'p0', style('rudolph'));
    await version(c, 'a1', 'p0', style('frosty'));
    await version(c, 'b0', 'p1', style('rudolph'));
    const o = await order(c, 1000);
    const src = await sources(c);
    const round = o.guids.slice(0, 3).map((g) => src.get(g).source_guid);
    assert.notEqual(round[0], round[1]);
    assert.notEqual(round[1], round[2]);
  }));

  test('styles are spread out, roles only after them', () => withRollback(async (c) => {
    await photos(c, 9);
    const styles = ['rudolph', 'rudolph', 'rudolph', 'frosty', 'frosty', 'frosty', 'grinch_1966', 'grinch_1966', 'grinch_1966'];
    for (let i = 0; i < 9; i++) await version(c, `v${i}`, `p${i}`, style(styles[i]));
    const o = await order(c, 1000);
    const src = await sources(c);
    const seq = o.guids.map((g) => src.get(g).casting.treatment);
    for (let i = 1; i < seq.length; i++) assert.notEqual(seq[i], seq[i - 1], `same style back to back at ${i}`);
  }));

  test('versions of photos sent close together never play back to back, nor the same style', () => withRollback(async (c) => {
    // 20 bursts of three photos sent minutes apart, the bursts days apart: one style run through each burst.
    await photos(c, 60);
    for (let i = 0; i < 60; i++) {
      await c.query('update frame_media set sent_at = now() - make_interval(days => $2, mins => $3) where attachment_guid = $1',
        [`p${i}`, 3 * Math.floor(i / 3), i % 3]);
      await version(c, `v${i}`, `p${i}`, style(`style${i % 8}`));
    }
    const o = await order(c, 1000);
    const src = await sources(c);
    const seq = o.guids.map((g) => src.get(g));
    const burst = (v) => Math.floor(Number(v.source_guid.slice(1)) / 3);
    for (let i = 1; i < seq.length; i++) {
      assert.notEqual(burst(seq[i]), burst(seq[i - 1]), `same burst back to back at ${i}`);
      assert.notEqual(seq[i].casting.treatment, seq[i - 1].casting.treatment, `same style back to back at ${i}`);
    }
  }));

  test('characters in their own photo are not a style, their roles are spaced', () => withRollback(async (c) => {
    await photos(c, 4);
    await version(c, 'e0', 'p0', figures('elf'));
    await version(c, 'e1', 'p1', figures('elf'));
    await version(c, 's0', 'p2', figures('santa'));
    await version(c, 's1', 'p3', figures('santa'));
    const o = await order(c, 1000);
    const src = await sources(c);
    const seq = o.guids.slice(0, 4).map((g) => src.get(g).casting.cast[0].role);
    for (let i = 1; i < 4; i++) assert.notEqual(seq[i], seq[i - 1]);
  }));

  test('a new version keeps what played this round and the one on screen', () => withRollback(async (c) => {
    await photos(c, 6);
    for (let i = 0; i < 5; i++) await version(c, `v${i}`, `p${i}`, style(`s${i}`));
    const before = await order(c, 1000);
    await version(c, 'v5', 'p5', style('s5'));
    const after = await order(c, 1002);                // three have played (1000-1002), the third is on screen
    assert.equal(after.start_slot, '1000');
    assert.deepEqual(after.guids.slice(0, 3), before.guids.slice(0, 3));
    assert.deepEqual(after.guids.slice(0, 6).sort(), ['v0', 'v1', 'v2', 'v3', 'v4', 'v5']);
  }));

  test('a removed version leaves the screen at once and the rest of the round', () => withRollback(async (c) => {
    await photos(c, 5);
    for (let i = 0; i < 5; i++) await version(c, `v${i}`, `p${i}`, style(`s${i}`));
    const before = await order(c, 1000);
    const onScreen = before.guids[2];
    await c.query("update frame_holiday_media set status = 'removed' where guid = $1", [onScreen]);
    const after = await order(c, 1002);
    assert.deepEqual(after.guids.slice(0, 2), before.guids.slice(0, 2));
    assert.notEqual(after.guids[2], onScreen);
    assert.ok(!after.guids.slice(2).includes(onScreen));
  }));

  test('the triggers rebuild it: a new version, a removal, a new slot length', () => withRollback(async (c) => {
    await photos(c, 3, true);
    await version(c, 'v0', 'p0', style('a'));
    await version(c, 'v1', 'p1', style('b'));
    let o = (await c.query("select * from frame_holiday_order where holiday = 'Test'")).rows[0];
    assert.deepEqual([...o.guids.slice(0, 2)].sort(), ['v0', 'v1']);
    await c.query("update frame_holiday_media set status = 'removed' where guid = 'v1'");
    o = (await c.query("select * from frame_holiday_order where holiday = 'Test'")).rows[0];
    assert.ok(!o.guids.slice(o.guids.length - 3).includes('v1'));
    await c.query('update frame_clock set holiday_slot_s = 600 where id');
    o = (await c.query("select * from frame_holiday_order where holiday = 'Test'")).rows[0];
    assert.equal(o.slot_s, 600);
    await c.query("update frame_holiday_media set status = 'removed' where guid = 'v0'");
    assert.equal((await c.query("select 1 from frame_holiday_order where holiday = 'Test'")).rowCount, 0);
  }));

  test('special days with no casting are spaced by their original photo', () => withRollback(async (c) => {
    await photos(c, 2);
    for (const [g, p] of [['a', 'p0'], ['b', 'p0'], ['c', 'p1'], ['d', 'p1']]) await version(c, g, p, null, 'Easter');
    const o = await order(c, 1000, 'Easter');
    const src = await sources(c);
    const seq = o.guids.map((g) => src.get(g).source_guid);
    for (let i = 1; i < seq.length; i++) assert.notEqual(seq[i], seq[i - 1]);
  }));

  test('a frame reads it; nobody else does, and a frame cannot write it', () => withRollback(async (c) => {
    await photos(c, 1);
    await version(c, 'v0', 'p0', style('a'));
    await order(c, 1000);
    const as = async (claims, sql) => {
      await c.query('savepoint s');
      await c.query('set local role authenticated');
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      try { return await c.query(sql); } finally { await c.query('rollback to savepoint s'); }
    };
    const frame = { role: 'authenticated', app_metadata: { role: 'frame' } };
    assert.equal((await as(frame, 'select 1 from frame_holiday_order')).rowCount, 1);
    assert.equal((await as({ role: 'authenticated', app_metadata: {} }, 'select 1 from frame_holiday_order')).rowCount, 0);
    await assert.rejects(as(frame, "update frame_holiday_order set guids = '{}'"), /permission denied/);
    await assert.rejects(as(frame, "select frame_holiday_reorder('Test')"), /permission denied/);
  }));

  test('at full size it stays quick and keeps photos and styles apart', () => withRollback(async (c) => {
    // 400 versions of 300 photos, 60% in twelve styles and 40% characters, like the Christmas set.
    await photos(c, 300);
    const roles = ['elf', 'santa', 'mrs_claus', 'angel', 'gingerbread', 'jack_frost', 'reindeer', 'snowman'];
    for (let i = 0; i < 400; i++) {
      const casting = i % 5 < 3 ? style(`style${i % 12}`) : figures(roles[i % 8], roles[(i * 3) % 8]);
      await version(c, `v${i}`, `p${(i * 7) % 300}`, casting);
    }
    const t0 = Date.now();
    const o = await order(c, 1000);
    const ms = Date.now() - t0;
    assert.equal(o.round_starts.length, 3);            // a day is 288 slots, fewer than three rounds of 400
    assert.ok(ms < 1500, `took ${ms} ms`);
    const src = await sources(c);
    const seq = o.guids.map((g) => src.get(g));
    let sameStyle = 0;
    for (let i = 1; i < seq.length; i++) {
      assert.notEqual(seq[i].source_guid, seq[i - 1].source_guid, `same photo back to back at ${i}`);
      const a = seq[i].casting.treatment, b = seq[i - 1].casting.treatment;
      if (a === b && a !== 'christmas_figures') sameStyle++;
    }
    assert.equal(sameStyle, 0);
    console.log(`400 versions, ${seq.length} entries in ${ms} ms`);
  }));
});

// frame_holiday_best (00391, docs/holidays.md § The best ones more often). The weave reads the real clock, so these
// go through the real triggers rather than an order made for a chosen moment.
describe('frame_holiday_best', () => {
  const N = 60, BEST = ['v3', 'v11', 'v19', 'v27', 'v35', 'v43', 'v51', 'v59'];
  async function christmas(c) {
    await c.query('update frame_clock set holiday_slot_s = 60 where id');
    await photos(c, N, true);
    await c.query(`update frame_media set sent_at = now() - make_interval(days => 400 - substr(attachment_guid, 2)::int)
                    where attachment_guid ~ '^p[0-9]+$'`);
    await c.query('alter table frame_holiday_media disable trigger frame_holiday_order_insert');
    for (let i = 0; i < N; i++) await version(c, `v${i}`, `p${i}`, style(`s${i % 7}`));
    await c.query('alter table frame_holiday_media enable trigger frame_holiday_order_insert');
    await c.query("select frame_holiday_reorder('Test')");
  }
  const row = async (c) => (await c.query("select * from frame_holiday_order where holiday = 'Test'")).rows[0];
  const name = (c, guids) => c.query('insert into frame_holiday_best (guid) select unnest($1::text[])', [guids]);
  const slotNow = async (c) =>
    Number((await c.query('select floor(extract(epoch from clock_timestamp()) / 60)::bigint s')).rows[0].s);
  // The entry in slot `s` (the one on screen when it was read), then what is to come. A minute may turn mid-test, so
  // the same slot is read before and after a change.
  const live = async (c, s) => {
    const o = await row(c);
    return o.guids.slice((s ?? await slotNow(c)) - Number(o.start_slot));
  };
  const share = (seq) => seq.filter((g) => BEST.includes(g)).length / seq.length;

  test('about every other slot is a best one, evenly shared, and the others all still play', () =>
    withRollback(async (c) => {
      await christmas(c);
      const s = await slotNow(c), before = await live(c, s);
      await name(c, BEST);
      const seq = await live(c, s), next = seq.slice(1, 241);
      assert.equal(seq[0], before[0], 'the picture on screen stays');
      assert.ok(share(next) > 0.4 && share(next) < 0.65, `share ${share(next)}`);
      const times = BEST.map((b) => next.filter((g) => g === b).length);
      assert.ok(Math.max(...times) <= 2 * Math.min(...times), `each: ${times}`);
      assert.equal(new Set(next).size, N, 'every version still plays');
      for (let i = 1; i < next.length; i++) assert.notEqual(next[i], next[i - 1], `back to back at ${i}`);
    }));

  test('a new version does not undo it, and gets its own turn', () => withRollback(async (c) => {
    await christmas(c);
    await name(c, BEST);
    const s = await slotNow(c), up = (await live(c, s))[0];
    await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, status, storage_path)
                   values ('p99', 'p99', now(), 'test', 'ready', 'x.jpg')`);
    await version(c, 'v99', 'p99', style('s2'));
    const seq = await live(c, s), next = seq.slice(1, 141);
    assert.equal(seq[0], up);
    assert.ok(next.includes('v99'));
    assert.ok(share(next) > 0.4 && share(next) < 0.65, `share ${share(next)}`);
  }));

  test('one no longer ready stops playing, and with none named the order is the ordinary one', () =>
    withRollback(async (c) => {
      await christmas(c);
      await name(c, BEST);
      await c.query("update frame_holiday_media set status = 'removed' where guid = 'v3'");
      assert.ok(!(await live(c)).slice(1).includes('v3'));
      await c.query('delete from frame_holiday_best');
      const o = await row(c), from = o.round_starts[1] - 1;
      assert.equal(new Set(o.guids.slice(from, from + N - 1)).size, N - 1, 'once each a round again');
    }));

  test('no signed-in user reads the list', () => withRollback(async (c) => {
    await c.query('set local role authenticated');
    await assert.rejects(c.query('select * from frame_holiday_best'), /permission denied/);
  }));
});
