// Guest game sessions for the Non-Local Frame (migrations 00280, 00281). No frame user reads or writes
// frame_guest_games: the game server (signed in as the emulator frame user) reaches a session only through the
// security-definer functions, each gated on a link secret's hash; and the trigger on frame_games runs after every
// game write, so it must never fail an ordinary family game.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const as = async (c, role, claims, sql, params = []) => {
  await c.query('savepoint s');
  await c.query(`set local role ${role}`);
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  try {
    const r = await c.query(sql, params);
    await c.query('release savepoint s');
    await c.query('reset role');
    return r;
  } catch (e) {
    await c.query('rollback to savepoint s');
    await c.query('reset role');
    throw e;
  }
};

const emulator = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'emulator' } };
const phone = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'phone-jared', person: 'p-jared' } };
const user = { role: 'authenticated', app_metadata: {} };

async function seed(c, status = 'lobby') {
  const { rows: [u] } = await c.query(`insert into auth.users (id, email) values (gen_random_uuid(), 'host@test') returning id`);
  const { rows: [g] } = await c.query(`insert into frame_guest_games
      (host_user_id, kind, mode, host_player, host_person, family_players, invite_hash, host_hash, status)
    values ($1, 'ghost', 'individual', 'p-jared', 'p-jared', '["p-jared"]', 'ih', 'hh', $2) returning id`, [u.id, status]);
  return g.id;
}
const row = async (c, id) => (await c.query('select * from frame_guest_games where id = $1', [id])).rows[0];

describe('frame_guest_games', () => {
  test('ordinary game writes are untouched by the trigger, whatever the state holds', () => withRollback(async (c) => {
    for (const state of [{ players: ['jared', 'gantt'] }, { guest_session_id: '' }, { guest_session_id: 'junk' }]) {
      const { rows: [g] } = await c.query(`insert into frame_games (kind, state) values ('ghost', $1) returning id`, [state]);
      await c.query(`update frame_games set rev = rev + 1, active = false where id = $1`, [g.id]);
    }
  }));

  test('a guest game going inactive ends its session', () => withRollback(async (c) => {
    const id = await seed(c, 'playing');
    const { rows: [g] } = await c.query(`insert into frame_games (kind, state) values ('ghost', $1) returning id`,
      [{ guest_session_id: id }]);
    await c.query('update frame_guest_games set game_id = $1 where id = $2', [g.id, id]);
    await c.query('update frame_games set rev = rev + 1 where id = $1', [g.id]);
    assert.equal((await row(c, id)).status, 'playing');
    await c.query('update frame_games set active = false where id = $1', [g.id]);
    assert.equal((await row(c, id)).status, 'ended');
  }));

  test('a won guest game ends its session', () => withRollback(async (c) => {
    const id = await seed(c, 'playing');
    const { rows: [g] } = await c.query(`insert into frame_games (kind, state) values ('ghost', $1) returning id`,
      [{ guest_session_id: id }]);
    await c.query('update frame_guest_games set game_id = $1 where id = $2', [g.id, id]);
    await c.query(`update frame_games set state = state || '{"winner": "p-jared"}' where id = $1`, [g.id]);
    assert.equal((await row(c, id)).status, 'ended');
  }));

  test('guests join with the invite hash only, and names are checked', () => withRollback(async (c) => {
    const id = await seed(c);
    const { rows: [{ j }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', ' Ann ') j`, [id]);
    assert.equal(j.name, 'Ann');
    assert.match(j.guest_id, /^guest:Ann:[0-9a-f-]{36}$/);
    await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob')`, [id]);
    assert.deepEqual((await row(c, id)).guests.map((g) => g.name), ['Ann', 'Bob']);
    await assert.rejects(as(c, 'authenticated', emulator, `select frame_guest_join($1, 'wrong', 'Eve')`, [id]), /no longer available/);
    await assert.rejects(as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', '  ')`, [id]), /1 to 40/);
    await assert.rejects(as(c, 'authenticated', user, `select frame_guest_join($1, 'ih', 'Eve')`, [id]), /not a frame/);
  }));

  test('Go starts the game with exactly the selected players; a joined guest left out is removed', () => withRollback(async (c) => {
    const id = await seed(c);
    const { rows: [{ j }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Ann') j`, [id]);
    const { rows: [{ k }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob') k`, [id]);
    const go = (hash, guests, family = ['p-jared', 'p-alyssa']) => as(c, 'authenticated', emulator,
      `select frame_guest_start($1, $2, $3, $4, $5) gid`, [id, hash, { players: [...family, ...guests] },
        JSON.stringify(family), JSON.stringify(guests)]);
    await assert.rejects(go('ih', [j.guest_id]), /cannot be started/);
    await assert.rejects(go('hh', ['guest:Eve:x']), /guest not in this session/);
    await assert.rejects(go('hh', [j.guest_id], []), /invalid players/);
    const { rows: [{ gid }] } = await go('hh', [j.guest_id]);
    const r = await row(c, id);
    assert.equal(r.status, 'playing');
    assert.equal(r.game_id, gid);
    assert.deepEqual(r.family_players, ['p-jared', 'p-alyssa']);
    assert.deepEqual(r.removed, [k.guest_id], 'Bob joined but was not selected');
    const { rows: [g] } = await c.query('select kind, state, active from frame_games where id = $1', [gid]);
    assert.equal(g.kind, 'ghost');
    assert.equal(g.active, true);
    assert.equal(g.state.guest_session_id, id);
    assert.equal(g.state.host_person, 'p-jared');
    assert.deepEqual(g.state.players, ['p-jared', 'p-alyssa', j.guest_id]);
    assert.deepEqual(g.state.player_names, { [j.guest_id]: 'Ann' });
  }));

  test('Go needs no guest to have joined, and one joining later is placed in the game', () => withRollback(async (c) => {
    const id = await seed(c);
    const { rows: [{ gid }] } = await as(c, 'authenticated', emulator, `select frame_guest_start($1, 'hh', $2, '["p-jared"]', '[]') gid`,
      [id, { players: ['p-jared'], letters: { 'p-jared': 0 } }]);
    assert.equal((await row(c, id)).status, 'playing');
    const { rows: [{ k }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob') k`, [id]);
    const { rows: [g] } = await c.query('select state from frame_games where id = $1', [gid]);
    assert.deepEqual(g.state.players, ['p-jared', k.guest_id]);
  }));

  test('a guest joining a Ghost game under way is added to its players', () => withRollback(async (c) => {
    const id = await seed(c);
    const { rows: [{ j }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Ann') j`, [id]);
    const { rows: [{ gid }] } = await as(c, 'authenticated', emulator, `select frame_guest_start($1, 'hh', $2, '["p-jared"]', $3) gid`,
      [id, { players: ['p-jared', j.guest_id], letters: { 'p-jared': 0, [j.guest_id]: 0 } }, JSON.stringify([j.guest_id])]);
    const { rows: [{ k }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob') k`, [id]);
    const { rows: [g] } = await c.query('select state, rev from frame_games where id = $1', [gid]);
    assert.deepEqual(g.state.players, ['p-jared', j.guest_id, k.guest_id]);
    assert.equal(g.state.letters[k.guest_id], 0);
    assert.equal(g.rev, 1);
  }));

  test('a guest joining Codenames under way waits for the next round', () => withRollback(async (c) => {
    const id = await seed(c);
    await c.query(`update frame_guest_games set kind = 'clue' where id = $1`, [id]);
    const { rows: [{ j }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Ann') j`, [id]);
    const { rows: [{ gid }] } = await as(c, 'authenticated', emulator, `select frame_guest_start($1, 'hh', $2, '["p-jared"]', $3) gid`,
      [id, { teams: { a: ['p-jared'], b: [j.guest_id] }, pending_players: [] }, JSON.stringify([j.guest_id])]);
    const { rows: [{ k }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob') k`, [id]);
    assert.deepEqual((await c.query('select state from frame_games where id = $1', [gid])).rows[0].state.pending_players, [k.guest_id]);
    await assert.rejects(as(c, 'authenticated', emulator, `select frame_guest_remove($1, 'hh', $2)`, [id, k.guest_id]), /does not exist/);
  }));

  test('only a lobby can be cancelled, and only with the host hash', () => withRollback(async (c) => {
    const id = await seed(c);
    assert.equal((await as(c, 'authenticated', emulator, `select frame_guest_cancel($1, 'ih') ok`, [id])).rows[0].ok, false);
    assert.equal((await as(c, 'authenticated', emulator, `select frame_guest_cancel($1, 'hh') ok`, [id])).rows[0].ok, true);
    assert.equal((await row(c, id)).status, 'cancelled');
    await assert.rejects(as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Ann')`, [id]), /no longer available/);
  }));

  test('no frame user reads or writes the table, the emulator user included; anon sees nothing', () => withRollback(async (c) => {
    await seed(c);
    for (const who of [phone, emulator, user]) {
      await assert.rejects(as(c, 'authenticated', who, 'select id from frame_guest_games'), /permission denied/);
      await assert.rejects(as(c, 'authenticated', who, `update frame_guest_games set status = 'ended'`), /permission denied/);
    }
    await assert.rejects(as(c, 'anon', {}, 'select 1 from frame_guest_games'), /permission denied/);
    await assert.rejects(as(c, 'anon', {}, `select frame_guest_session(gen_random_uuid(), 'ih')`), /permission denied/);
    const { rows: [p] } = await c.query(`select count(*)::int n from pg_publication_tables
      where pubname = 'supabase_realtime' and tablename = 'frame_guest_games'`);
    assert.equal(p.n, 0, 'no row events either');
  }));

  test('the server reads a session only with a secret hash, and never sees a hash', () => withRollback(async (c) => {
    const id = await seed(c);
    const read = (who, fn, hash) => as(c, 'authenticated', who, `select ${fn}($1, $2) r`, [id, hash]).then((x) => x.rows[0].r);
    const guestView = await read(emulator, 'frame_guest_session', 'ih');
    assert.equal(guestView.id, id);
    assert.equal(guestView.status, 'lobby');
    for (const k of ['invite_hash', 'host_hash', 'host_user_id']) assert.equal(k in guestView, false, k);
    assert.equal(await read(emulator, 'frame_guest_session', 'hh'), null, 'the host secret is not the link');
    const hostView = await read(emulator, 'frame_guest_host_session', 'hh');
    assert.ok(hostView.host_user_id);
    assert.equal('host_hash' in hostView, false);
    assert.equal(await read(emulator, 'frame_guest_host_session', 'ih'), null);
    await assert.rejects(read(phone, 'frame_guest_session', 'ih'), /not the game server/);
    await assert.rejects(read(phone, 'frame_guest_host_session', 'hh'), /not the game server/);
  }));

  test('only the server creates a session, Household or Individual', () => withRollback(async (c) => {
    const { rows: [u] } = await c.query(`insert into auth.users (id, email) values (gen_random_uuid(), 'host@test') returning id`);
    const make = (who, mode, kind = 'clue') => as(c, 'authenticated', who,
      `select frame_guest_create($1, $2, $3, 'jared', 'p-jared', '["jared","nash"]', 'ih2', 'hh2') r`, [u.id, kind, mode]);
    const { rows: [{ r }] } = await make(emulator, 'household');
    assert.equal(r.status, 'lobby');
    const stored = await row(c, r.id);
    assert.equal(stored.mode, 'household');
    assert.equal(stored.host_user_id, u.id);
    assert.deepEqual(stored.family_players, ['jared', 'nash']);
    await assert.rejects(make(emulator, 'invite'), /unsupported game/);
    await assert.rejects(make(emulator, 'individual', 'telephone'), /unsupported game/);
    await assert.rejects(make(phone, 'individual'), /not the game server/);
  }));
});
