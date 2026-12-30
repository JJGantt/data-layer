// The back end choosing every slot's photo (migration 00364, non-local-frame docs/software.md § The back end chooses
// the photo): frame_slot_pick by the frames' rules (frame/slideshow.py), frame_slot_tick writing it to frame_display,
// and a swipe standing for the rest of its slot on the database's clock. frame_display and frame_clock are single
// live rows, so every test runs in a rolled-back transaction and sets the clock it needs itself.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const BACKEND = '00000000-0000-0000-0000-000000000000';
const DEVICE = '11111111-1111-1111-1111-111111111111';

// frame/slideshow.py _fnv1a and library_pick, as the frames compute them.
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(text, 'utf8')) h = Number((BigInt(h ^ b) * 0x01000193n) & 0xffffffffn);
  return h;
}
const mod = (a, n) => ((a % n) + n) % n;
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
function roundWalk(n, rnd) {
  const base = Math.floor(n * 0.381966 + 0.5), jitter = Math.max(1, Math.floor(n / 25));
  let s = Math.max(1, base + (fnv1a(`s:${rnd}`) % jitter) - Math.floor(jitter / 2));
  while (gcd(s, n) !== 1) s += 1;
  return [mod(rnd * (Math.floor(n / 2) - base), n), s % n || 1];
}
// `sent`: guid -> a sortable sent time; without it every photo ties and the guid decides.
function libraryPick(guids, slot, sent = {}) {
  const at = (g) => sent[g] ?? 0;
  const g = [...new Set(guids.filter(Boolean))].sort((a, b) => at(a) - at(b) || (a < b ? -1 : a > b ? 1 : 0));
  const n = g.length;
  if (!n) return null;
  const rnd = Math.floor(slot / n), pos = slot % n, prev = roundWalk(n, rnd - 1)[0];
  let [c, step] = roundWalk(n, rnd);
  const gap = (a, b) => Math.min(mod(a - b, n), mod(b - a, n));
  if (gap(c - step, prev) > gap(c + step, prev)) step = -step;
  return g[mod(c + (pos + 1) * step, n)];
}

async function clock(c, { slot = 1800, holiday = 60, fake = '2026-07-04' } = {}) {
  await c.query('update frame_clock set slot_s = $1, holiday_slot_s = $2, fake_date = $3 where id', [slot, holiday, fake]);
  await c.query('delete from frame_display');
  await c.query('delete from frame_media');
}

async function photo(c, guid, ago = 86400 * 30) {
  await c.query(`insert into frame_media (attachment_guid, message_guid, sent_at, claimed_by, claimed_at, status, storage_path,
                   fill_box)
                 values ($1, $1, now() - make_interval(secs => $2), 'test', now() - make_interval(secs => $2), 'ready', 'x.jpg',
                   '{"x":0,"y":0,"w":1,"h":1}'::jsonb)`, [guid, ago]);
}

const display = async (c) => (await c.query('select * from frame_display')).rows[0];
const pick = async (c, at = null) =>
  (await c.query('select * from frame_slot_pick(coalesce($1::timestamptz, now()))', [at])).rows[0];

describe('frame_slot_pick', () => {
  test('the hash and the library walk are the frames\' own', () => withRollback(async (c) => {
    for (const t of ['', '12:abc-é', '7:CC5A25C5-7C0F-4D06-9343-AE0126A2AF1E']) {
      const { rows } = await c.query('select frame_fnv1a($1) h', [t]);
      assert.equal(Number(rows[0].h), fnv1a(t), t);
    }
    const guids = Array.from({ length: 23 }, (_, i) => `g${i}-${(i * 7919) % 101}`);
    for (const slot of [0, 5, 22, 23, 24, 29961104, 1498051]) {
      const { rows } = await c.query('select frame_library_pick($1, $2) g', [guids, slot]);
      assert.equal(rows[0].g, libraryPick(guids, slot), String(slot));
    }
  }));

  test('photos sent close together never play one after the other, every photo once a round', () => withRollback(async (c) => {
    await clock(c);
    const n = 40, sent = {}, guids = [];
    for (let i = 0; i < n; i++) {
      const g = `p${(i * 17) % n}`;                        // guid order unlike sent order
      guids.push(g); sent[g] = i;
      await photo(c, g, 86400 * 90 - i * 600);             // ten minutes apart
    }
    const first = n * 37000;
    const { rows } = await c.query(
      'select s::int, frame_library_pick($1, s) g from generate_series($2::bigint, $2::bigint + $3) s order by s', [guids, first, 3 * n]);
    const seq = rows.map((r) => r.g);
    assert.deepEqual(seq, rows.map((r) => libraryPick(guids, r.s, sent)), 'ranked by sent_at, as the frames do');
    assert.equal(new Set(seq.slice(0, n)).size, n);
    for (let i = 1; i < seq.length; i++) {
      const d = mod(sent[seq[i]] - sent[seq[i - 1]], n);
      assert.ok(Math.min(d, n - d) >= 0.3 * n, `${seq[i - 1]} then ${seq[i]}`);
    }
  }));

  test('a date with no versions plays the whole library in slots of slot_s', () => withRollback(async (c) => {
    await clock(c);
    for (const g of ['a', 'b', 'c', 'd']) await photo(c, g);
    const p = await pick(c);
    const { rows } = await c.query('select floor(extract(epoch from now()) / 1800)::bigint s');
    assert.equal(Number(p.slot), Number(rows[0].s));
    assert.equal(p.slot_s, 1800);
    assert.equal(p.holiday, null);
    assert.equal(p.guid, libraryPick(['a', 'b', 'c', 'd'], Number(p.slot)));
  }));

  test('the photo day turns at 4 AM Eastern, across both changes of clocks', () => withRollback(async (c) => {
    for (const [at, day] of [['2026-12-26 03:59:59', '2026-12-25'], ['2026-12-26 04:00', '2026-12-26'],
                             ['2027-03-14 03:30', '2027-03-13'], ['2027-03-14 04:00', '2027-03-14'],
                             ['2026-11-01 03:59', '2026-10-31'], ['2026-11-01 04:00', '2026-11-01']]) {
      const { rows } = await c.query(`select frame_day($1::timestamp at time zone 'America/New_York')::text d`, [at]);
      assert.equal(rows[0].d, day, at);
    }
  }));

  test('a date with versions plays its play order in holiday slots, without the version of a photo sent today', () =>
    withRollback(async (c) => {
      await clock(c, { fake: null });
      const { rows: [{ d }] } = await c.query(`select to_char(public.frame_day(now()), 'MM-DD') d`);
      const name = d === '12-25' ? 'Christmas' : d;
      await photo(c, 'today', 60);
      await photo(c, 'old1');
      await photo(c, 'old3');
      await c.query('delete from frame_holiday_order where holiday = $1', [name]);
      await c.query(`delete from frame_holiday_media where holiday = $1`, [name]);
      for (const [g, src] of [['v1', 'old1'], ['v2', 'today'], ['v3', 'old3']]) {
        await c.query(`insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, status)
                       values ($1, $2, $3, 'realistic', 'y.jpg', 'y.jpg', 'ready')`, [g, src, name]);
      }
      const now = await pick(c);
      await c.query(`insert into frame_holiday_order (holiday, slot_s, start_slot, guids, round_starts)
                     values ($1, 60, $2, '{v3,v2,v1}', '{1}')
                     on conflict (holiday) do update set slot_s = 60, start_slot = excluded.start_slot, guids = excluded.guids`,
        [name, Number(now.slot)]);
      const at = (k) => new Date((Number(now.slot) + k) * 60000 + 5000).toISOString();
      const seq = [];
      for (let k = 0; k < 4; k++) seq.push((await pick(c, at(k))).guid);
      assert.deepEqual(seq, ['v3', 'v1', 'v3', 'v1']);
      assert.equal((await pick(c, at(0))).holiday, name);
    }));
});

// Jared, 2026-12-30: a photo that was live does not come round again the same day.
describe('a photo live today rests until the next photo day', () => {
  const stroke = (on, ago = 0) => [`insert into frame_strokes (attachment_guid, author, tool, color, size, points, created_at)
    values ($1, gen_random_uuid(), 'marker', '#ff0000', 0.01, '[]'::jsonb, now() - make_interval(secs => $2))`, [on, ago]];
  const reaction = (on) => [`insert into frame_reactions (attachment_guid, kind, x, y, author) values ($1, 'heart', 0.5, 0.5, gen_random_uuid())`, [on]];
  const tapback = (on) => [`insert into frame_messages (guid, sent_at, kind, reaction, post_guid, claimed_by)
    values ('t', now(), 'reaction', 'loved', $1, 'test')`, [on]];
  // Every photo the next nine slots show.
  const shown = async (c) => new Set((await c.query(
    `select (select p.guid from frame_slot_pick(now()) p) g
     union select (frame_slot_pick(now() + make_interval(secs => k * 60))).guid from generate_series(1, 8) k`)).rows.map((r) => r.g));
  const rested = async (c, at = '0 seconds') =>
    (await c.query('select frame_rested(now() + $1::interval) r', [at])).rows[0].r.sort();
  async function library(c) {
    await clock(c, { slot: 60, fake: null });
    await c.query('delete from frame_strokes');
    await c.query('delete from frame_reactions');
    await c.query('delete from frame_messages');
    await c.query('delete from frame_holiday_media');
    for (const g of ['a', 'b', 'c', 'd']) await photo(c, g);
  }

  for (const [name, make] of Object.entries({ drawn: stroke, reacted: reaction, tapped: tapback }))
    test(`one ${name} on in the library's rotation`, () => withRollback(async (c) => {
      await library(c);
      await c.query(...make('b'));
      assert.deepEqual(await rested(c), ['b']);
      const seen = await shown(c);
      assert.ok(!seen.has('b') && seen.size > 1, [...seen].join());
      assert.deepEqual(await rested(c, '1 day'), [], 'it is back the next day');
    }));

  test('one sent today, and one drawn on an earlier day plays', () => withRollback(async (c) => {
    await library(c);
    await photo(c, 'new', 5);
    await c.query(...stroke('b', 86400));
    assert.deepEqual(await rested(c), ['new']);
    assert.ok(!(await shown(c)).has('new'));
  }));

  test('a version drawn on rests its photo, with every version of it', () => withRollback(async (c) => {
    await library(c);
    const { rows: [{ d }] } = await c.query(`select to_char(public.frame_day(now()), 'MM-DD') d`);
    const name = d === '12-25' ? 'Christmas' : d;
    for (const [g, src] of [['va', 'a'], ['vb', 'b'], ['vb2', 'b'], ['vc', 'c']])
      await c.query(`insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, status)
                     values ($1, $2, $3, 'realistic', 'y.jpg', 'y.jpg', 'ready')`, [g, src, name]);
    await c.query(...stroke('vb'));
    assert.deepEqual(await rested(c), ['b']);
    assert.deepEqual([...await shown(c)].sort(), ['va', 'vc']);
  }));

  test('with every photo resting they all play, rather than none', () => withRollback(async (c) => {
    await library(c);
    for (const g of ['a', 'b', 'c', 'd']) await c.query(...stroke(g));
    assert.ok((await shown(c)).size > 1);
  }));
});

describe('frame_slot_tick', () => {
  test('writes the slot\'s photo once, as the back end, with the slot\'s end', () => withRollback(async (c) => {
    await clock(c);
    for (const g of ['a', 'b', 'c']) await photo(c, g);
    await c.query('select frame_slot_tick()');
    const d = await display(c), p = await pick(c);
    assert.equal(d.kind, 'slot');
    assert.equal(d.guid, p.guid);
    assert.equal(d.updated_by, BACKEND);
    assert.equal(d.expires_at.getTime(), (Number(p.slot) + 1) * 1800 * 1000);
    const at = d.updated_at;
    await c.query('select frame_slot_tick()');
    assert.equal((await display(c)).updated_at.getTime(), at.getTime(), 'nothing written again in the same slot');
  }));

  test('leaves a held arrival alone', () => withRollback(async (c) => {
    await clock(c);
    await photo(c, 'a');
    await c.query(`insert into frame_display (id, guid, kind, slot, updated_by) values (true, 'a', 'resume', 1, $1)`, [DEVICE]);
    await c.query('select frame_slot_tick()');
    assert.equal((await display(c)).kind, 'resume');
  }));

  test('a swipe stands for the rest of its slot on the database\'s clock, and the tick leaves it', () =>
    withRollback(async (c) => {
      await clock(c);
      for (const g of ['a', 'b']) await photo(c, g);
      await c.query(`insert into frame_display (id, guid, kind, slot, updated_by) values (true, 'b', 'swipe', 3, $1)`, [DEVICE]);
      const d = await display(c), p = await pick(c);
      assert.equal(Number(d.slot), Number(p.slot), 'the slot is the database\'s, not the device\'s');
      assert.equal(d.expires_at.getTime(), (Number(p.slot) + 1) * 1800 * 1000);
      await c.query('select frame_slot_tick()');
      assert.equal((await display(c)).kind, 'swipe');
    }));

  test('a change of slot length writes the pick again at once', () => withRollback(async (c) => {
    await clock(c);
    for (const g of ['a', 'b', 'c']) await photo(c, g);
    await c.query('select frame_slot_tick()');
    await c.query('update frame_clock set slot_s = 600 where id');
    const d = await display(c);
    assert.equal(d.kind, 'slot');
    assert.equal(d.expires_at.getTime() % (600 * 1000), 0);
    assert.equal(Number(d.slot), Number((await pick(c)).slot));
  }));

  test('a new play order for the holiday playing moves the slot\'s photo at once', () => withRollback(async (c) => {
    await clock(c, { fake: '2026-12-25' });
    await c.query("delete from frame_holiday_order where holiday = 'Christmas'");
    await c.query("delete from frame_holiday_media where holiday = 'Christmas'");
    for (const g of ['o1', 'o2']) await photo(c, g);
    for (const [g, src] of [['w1', 'o1'], ['w2', 'o2']]) {
      await c.query(`insert into frame_holiday_media (guid, source_guid, holiday, style, storage_path, portrait_path, status)
                     values ($1, $2, 'Christmas', 'realistic', 'y.jpg', 'y.jpg', 'ready')`, [g, src]);
    }
    const now = await pick(c);
    assert.equal(now.holiday, 'Christmas');
    await c.query(`insert into frame_holiday_order (holiday, slot_s, start_slot, guids, round_starts)
                   values ('Christmas', 60, $1, '{w1,w2}', '{1}')
                   on conflict (holiday) do update set slot_s = 60, start_slot = excluded.start_slot, guids = excluded.guids`,
    [Number(now.slot)]);
    assert.equal((await display(c)).guid, 'w1');
    await c.query(`update frame_holiday_order set guids = '{w2,w1}' where holiday = 'Christmas'`);
    assert.equal((await display(c)).guid, 'w2');
  }));
});
