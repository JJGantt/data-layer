// Starting a Non-Local Frame game by invitation, and its guest sessions (migrations 00280, 00281, 00285, 00286 and 00332). A game waits for
// its players in a frame_games row of its own, written only through the frame_lobby_* functions: any sign-in playing as the host (00294)
// picks players, starts and cancels, and everyone it picked plays at Go without answering (00330). Several games may
// be active at once, nobody in two of them (00346). No frame user reads or writes frame_guest_games: the game
// server (signed in as the emulator frame user) reaches a session only through the security-definer functions,
// each gated on a link secret's hash; and the trigger on frame_games runs after every game write, so it must never
// fail an ordinary family game.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const as = async (c, role, claims, sql, params = []) => {
  await c.query('savepoint s');
  await c.query(`set local role ${role}`);
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  // auth.uid() reads the older single setting in some Supabase images.
  await c.query("select set_config('request.jwt.claim.sub', $1, true)", [claims.sub || '']);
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

// A guest session as frame_guest_create leaves it: on its host's waiting game (00285), where Alyssa and Justin are picked.
// No other game is on.
async function seed(c, status = 'lobby', kind = 'ghost') {
  await c.query('update frame_games set active = false where active');
  const { rows: [u] } = await c.query(`insert into auth.users (id, email) values (gen_random_uuid(), 'host@test') returning id`);
  const { rows: [g] } = await c.query(`insert into frame_guest_games
      (host_user_id, kind, mode, host_player, host_person, family_players, invite_hash, host_hash, status)
    values ($1, $3, 'invite', 'p-jared', 'p-jared', '["p-jared"]', 'ih', 'hh', $2) returning id`, [u.id, status, kind]);
  if (status === 'lobby') {
    const { rows: [l] } = await c.query(`insert into frame_games (kind, state) values ($1, $2) returning id`, [kind,
      { lobby: true, startedBy: 'jared', host: 'p-jared', host_person: 'p-jared', host_user: u.id, guest_session_id: g.id,
        invites: { 'p-alyssa': { household: 'nash', status: 'accepted' }, 'p-justin': { household: 'nash', status: 'invited' } } }]);
    await c.query('update frame_guest_games set game_id = $1 where id = $2', [l.id, g.id]);
  }
  return g.id;
}
// A signed-in device: a frame of `household`, or with `person` that person's phone.
async function device(c, household, person) {
  const { rows: [u] } = await c.query(`insert into auth.users (id, email) values (gen_random_uuid(), $1 || gen_random_uuid() || '@test') returning id`, [household]);
  await c.query('insert into frame_households (user_id, household) values ($1, $2)', [u.id, household]);
  return { sub: u.id, role: 'authenticated',
           app_metadata: { role: 'frame', frame: person ? `phone-${person.slice(2)}` : household, ...(person ? { person } : {}) } };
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
    await assert.rejects(go('hh', [j.guest_id], ['p-jared', 'p-stuart']), /not the host and those who accepted/, 'Stuart was not picked');
    const lobby = (await row(c, id)).game_id;
    const { rows: [{ gid }] } = await go('hh', [j.guest_id]);
    const r = await row(c, id);
    assert.equal(r.status, 'playing');
    assert.equal(gid, lobby, 'the waiting game\'s own row becomes the game');
    assert.deepEqual(r.family_players, ['p-jared', 'p-alyssa']);
    assert.deepEqual(r.removed, [k.guest_id], 'Bob joined but was not selected');
    const { rows: [g] } = await c.query('select kind, state, active from frame_games where id = $1', [gid]);
    assert.equal(g.kind, 'ghost');
    assert.equal(g.active, true);
    assert.equal(g.state.guest_session_id, id);
    assert.equal(g.state.host_person, 'p-jared');
    assert.deepEqual(g.state.players, ['p-jared', 'p-alyssa', j.guest_id]);
    assert.deepEqual(g.state.player_names, { [j.guest_id]: 'Ann' });
    for (const k of ['lobby', 'invites', 'host_user']) assert.equal(k in g.state, false, k);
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
    const { rows: [{ rev }] } = await c.query('select rev from frame_games where id = $1', [gid]);
    const { rows: [{ k }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob') k`, [id]);
    const { rows: [g] } = await c.query('select state, rev from frame_games where id = $1', [gid]);
    assert.deepEqual(g.state.players, ['p-jared', j.guest_id, k.guest_id]);
    assert.equal(g.state.letters[k.guest_id], 0);
    assert.equal(g.rev, rev + 1, 'the join is a change to the game');
  }));

  test('a guest joining Codenames under way waits for the next round', () => withRollback(async (c) => {
    const id = await seed(c, 'lobby', 'clue');
    const { rows: [{ j }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Ann') j`, [id]);
    const { rows: [{ gid }] } = await as(c, 'authenticated', emulator, `select frame_guest_start($1, 'hh', $2, '["p-jared"]', $3) gid`,
      [id, { teams: { a: ['p-jared'], b: [j.guest_id] }, pending_players: [] }, JSON.stringify([j.guest_id])]);
    const { rows: [{ k }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob') k`, [id]);
    assert.deepEqual((await c.query('select state from frame_games where id = $1', [gid])).rows[0].state.pending_players, [k.guest_id]);
    await assert.rejects(as(c, 'authenticated', emulator, `select frame_guest_remove($1, 'hh', $2)`, [id, k.guest_id]), /does not exist/);
  }));

  test('guests join the drawing chain game before Go only, its plan being fixed then (00332)', () => withRollback(async (c) => {
    const id = await seed(c, 'lobby', 'telephone');
    const { rows: [{ j }] } = await as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Ann') j`, [id]);
    const { rows: [{ gid }] } = await as(c, 'authenticated', emulator, `select frame_guest_start($1, 'hh', $2, '["p-jared"]', $3) gid`,
      [id, { players: ['p-jared', j.guest_id], own: true, done: [], by: {} }, JSON.stringify([j.guest_id])]);
    const { rows: [{ rev }] } = await c.query('select rev from frame_games where id = $1', [gid]);
    await assert.rejects(as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Bob')`, [id]), /already started/);
    const { rows: [g] } = await c.query('select state, rev from frame_games where id = $1', [gid]);
    assert.deepEqual([g.state.players, g.rev], [['p-jared', j.guest_id], rev]);
    assert.equal((await row(c, id)).guests.length, 1);
  }));

  test('only a lobby can be cancelled, and only with the host hash', () => withRollback(async (c) => {
    const id = await seed(c);
    assert.equal((await as(c, 'authenticated', emulator, `select frame_guest_cancel($1, 'ih') ok`, [id])).rows[0].ok, false);
    assert.equal((await as(c, 'authenticated', emulator, `select frame_guest_cancel($1, 'hh') ok`, [id])).rows[0].ok, true);
    const r = await row(c, id);
    assert.equal(r.status, 'cancelled');
    assert.equal((await c.query('select active from frame_games where id = $1', [r.game_id])).rows[0].active, false,
      'its waiting game ends with it');
    await assert.rejects(as(c, 'authenticated', emulator, `select frame_guest_join($1, 'ih', 'Ann')`, [id]), /no longer available/);
  }));

  test('a waiting game holds who started it, the host and each invitation', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const host = await device(c, 'jared', 'p-jared');
    const open = (kind = 'clue') => as(c, 'authenticated', host, `select frame_lobby_open($1, 'p-jared', 'jared', 'p-jared',
      '[{"id":"nash","household":"nash"},{"id":"p-patti","household":"gantt"},{"id":"p-jim","household":"gantt"}]') gid`, [kind]);
    const { rows: [{ gid }] } = await open();
    const { rows: [g] } = await c.query('select kind, state from frame_games where id = $1', [gid]);
    assert.deepEqual(g.state, { lobby: true, startedBy: 'jared', host: 'p-jared', host_person: 'p-jared', host_user: host.sub,
      invites: { nash: { household: 'nash', status: 'invited' }, 'p-patti': { household: 'gantt', status: 'invited' },
                 'p-jim': { household: 'gantt', status: 'invited' } }, host_players: [] });
    await assert.rejects(open('ghost'), /a player is in another game/, 'its host is in it');
  }));

  // Several games at once (00346): nobody in two active games, a household playing as one counting as its people.
  test('several games run at once, as long as nobody is in two of them', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const open = async (dev, host, by, hostPerson, invites, own = []) => (await as(c, 'authenticated', dev,
      `select frame_lobby_open('ghost', $1, $2, $3, $4, '{}', $5) gid`,
      [host, by, hostPerson, JSON.stringify(invites), JSON.stringify(own)])).rows[0].gid;
    const jared = await device(c, 'jared', 'p-jared'), justin = await device(c, 'nash', 'p-justin');
    const gantts = await device(c, 'gantt'), stuart = await device(c, 'slyter', 'p-stuart');
    // Jared and Jim
    const a = await open(jared, 'p-jared', 'jared', 'p-jared', [{ id: 'p-jim', household: 'gantt' }]);
    // Justin and Stuart: nobody in the first
    const b = await open(justin, 'p-justin', 'nash', 'p-justin', [{ id: 'p-stuart', household: 'slyter' }]);
    assert.ok(b);
    // Patti, on the Gantts' frame, with Alyssa: a different person of a household already playing is free
    const d = await open(gantts, 'gantt', 'gantt', '', [{ id: 'p-alyssa', household: 'nash' }], [{ id: 'p-patti', household: 'gantt' }]);
    assert.ok(d);
    await assert.rejects(open(gantts, 'gantt', 'gantt', '', [], [{ id: 'gantt', household: 'gantt' }]), /a player is in another game/,
      'a household playing as one counts as every one of its people');
    await assert.rejects(open(stuart, 'p-stuart', 'slyter', 'p-stuart', [{ id: 'p-megan', household: 'slyter' }]),
      /a player is in another game/, 'its host is in another game');
    await assert.rejects(as(c, 'authenticated', jared, 'select frame_lobby_invite($1, $2, null)',
      [a, JSON.stringify([{ id: 'p-jim', household: 'gantt' }, { id: 'nash', household: 'nash' }])]),
      /a player is in another game/, 'a pick already in another game, a household against its people');
    await as(c, 'authenticated', jared, 'select frame_lobby_invite($1, $2, null)',
      [a, JSON.stringify([{ id: 'p-jim', household: 'gantt' }, { id: 'p-megan', household: 'slyter' }])]);
    // Started, its players hold as before; a move that leaves them as they were is never checked
    await as(c, 'authenticated', jared, 'select frame_lobby_start($1, $2)',
      [a, JSON.stringify({ players: ['p-jared', 'p-jim', 'p-megan'], turn: 'p-jared', frag: '', startedBy: 'jared' })]);
    await assert.rejects(open(await device(c, 'slyter'), 'slyter', 'slyter', '', [], [{ id: 'p-megan', household: 'slyter' }]),
      /a player is in another game/, 'a started game holds its players');
    await c.query(`update frame_games set state = state || '{"frag":"ab"}', rev = rev + 1 where id = $1`, [a]);
    // One who left is free again; a finished game holds nobody
    await assert.rejects(as(c, 'authenticated', justin, 'select frame_lobby_invite($1, $2, null)',
      [b, JSON.stringify([{ id: 'p-stuart', household: 'slyter' }, { id: 'p-megan', household: 'slyter' }])]), /a player is in another game/);
    await c.query(`update frame_games set state = state || '{"sittingOut":["p-megan"]}' where id = $1`, [a]);
    await as(c, 'authenticated', justin, 'select frame_lobby_invite($1, $2, null)',
      [b, JSON.stringify([{ id: 'p-stuart', household: 'slyter' }, { id: 'p-megan', household: 'slyter' }])]);
    await c.query(`update frame_games set state = state || '{"winner":"p-jared"}' where id = $1`, [a]);
    assert.ok(await open(await device(c, 'jared'), 'jared', 'jared', '', [{ id: 'p-jim', household: 'gantt' }], [{ id: 'jared', household: 'jared' }]));
    // Whoever writes it (last: a refused raw insert ends the transaction)
    await c.query(`insert into frame_games (kind, state) values ('telephone', '{}')`);
    await assert.rejects(c.query(`insert into frame_games (kind, state) values ('ghost', '{"players":["p-alyssa","jared"]}')`),
      /a player is in another game/);
  }));

  test('a frame locks in no one: its own household or its people are its own picks, never invited', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const frame = await device(c, 'nash');
    const { rows: [{ gid }] } = await as(c, 'authenticated', frame, `select frame_lobby_open('ghost', 'nash', 'nash', '',
      '[{"id":"jared","household":"jared"}]', '{}', '[{"id":"p-alyssa","household":"nash"}]') gid`);
    const st = async () => (await c.query('select state from frame_games where id = $1', [gid])).rows[0].state;
    assert.deepEqual((await st()).host_players, ['p-alyssa']);
    const invite = (inv, own) => as(c, 'authenticated', frame, 'select frame_lobby_invite($1, $2, $3)',
      [gid, JSON.stringify(inv), own === undefined ? null : JSON.stringify(own)]);
    await assert.rejects(invite([{ id: 'p-justin', household: 'nash' }]), /invalid invitations/, 'its own people are not invited');
    await assert.rejects(invite([], [{ id: 'nash', household: 'nash' }, { id: 'p-justin', household: 'nash' }]), /invalid players/,
      'a household or its people, never both');
    await assert.rejects(invite([], [{ id: 'p-megan', household: 'slyter' }]), /invalid players/, 'only its own household');
    await invite([{ id: 'jared', household: 'jared' }], [{ id: 'p-alyssa', household: 'nash' }, { id: 'p-justin', household: 'nash' }]);
    assert.deepEqual((await st()).host_players, ['p-alyssa', 'p-justin']);
    await invite([{ id: 'jared', household: 'jared' }]);
    assert.deepEqual((await st()).host_players, ['p-alyssa', 'p-justin'], 'left as they are');
    const start = (players) => as(c, 'authenticated', frame, 'select frame_lobby_start($1, $2)', [gid, { players, turn: players[0], own: true }]);
    await assert.rejects(start(['nash', 'jared']), /not the host and those who accepted/, 'not the household: its people were picked');
    await invite([{ id: 'jared', household: 'jared' }], []);
    await assert.rejects(start(['jared']), /not the host and those who accepted/, 'none of its own picked');
    await invite([{ id: 'jared', household: 'jared' }], [{ id: 'p-alyssa', household: 'nash' }]);
    await start(['jared', 'p-alyssa']);
    const g = await st();
    assert.deepEqual([g.players, g.startedBy, g.host_person, g.host_players, g.own], [['jared', 'p-alyssa'], 'nash', '', undefined, true],
      'started by the household, whichever of it plays; the game\'s own state (the drawing chain game\'s own prompts) kept');
  }));

  test('a phone has no own picks: its person is the host', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const host = await device(c, 'jared', 'p-jared');
    await assert.rejects(as(c, 'authenticated', host, `select frame_lobby_open('ghost', 'p-jared', 'jared', 'p-jared', '[]', '{}',
      '[{"id":"jared","household":"jared"}]')`), /invalid players/);
  }));

  test('everyone the host picks plays at Go without answering; nobody can answer (00330)', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const host = await device(c, 'jared', 'p-jared');
    const { rows: [{ gid }] } = await as(c, 'authenticated', host, `select frame_lobby_open('ghost', 'p-jared', 'jared', 'p-jared',
      '[{"id":"nash","household":"nash"},{"id":"p-patti","household":"gantt"},{"id":"p-jim","household":"gantt"}]') gid`);
    const { rows: [g] } = await c.query('select state from frame_games where id = $1', [gid]);
    assert.deepEqual(Object.fromEntries(Object.entries(g.state.invites).map(([k, v]) => [k, v.status])),
      { nash: 'invited', 'p-patti': 'invited', 'p-jim': 'invited' });
    const { rows: [{ n }] } = await c.query(`select count(*)::int n from pg_proc where proname = 'frame_lobby_answer'`);
    assert.equal(n, 0);
    const start = (players) => as(c, 'authenticated', host, 'select frame_lobby_start($1, $2)', [gid, { players, turn: players[0] }]);
    await assert.rejects(start(['p-jared', 'p-megan']), /not the host and those who accepted/, 'Megan was not picked');
    await start(['p-jared', 'nash', 'p-jim']);
    assert.deepEqual((await c.query('select state from frame_games where id = $1', [gid])).rows[0].state.players, ['p-jared', 'nash', 'p-jim']);
  }));

  test('the host picks, withdraws, starts with those picked, and cancels; nobody else may', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const host = await device(c, 'jared', 'p-jared'), gantts = await device(c, 'gantt'), slyters = await device(c, 'slyter');
    const { rows: [{ gid }] } = await as(c, 'authenticated', host, `select frame_lobby_open('ghost', 'p-jared', 'jared', 'p-jared',
      '[{"id":"gantt","household":"gantt"}]') gid`);
    const invite = (who, list) => as(c, 'authenticated', who, 'select frame_lobby_invite($1, $2) r', [gid, JSON.stringify(list)]);
    await assert.rejects(invite(gantts, []), /only the host/);
    const { rows: [{ r }] } = await invite(host, [{ id: 'gantt', household: 'gantt' }, { id: 'p-megan', household: 'slyter' },
                                                  { id: 'p-stuart', household: 'slyter' }]);
    assert.deepEqual(Object.keys(r).sort(), ['gantt', 'p-megan', 'p-stuart']);
    await invite(host, [{ id: 'gantt', household: 'gantt' }, { id: 'p-megan', household: 'slyter' }]);
    await assert.rejects(invite(host, [{ id: 'p-jared', household: 'jared' }]), /invalid invitations/, 'the host is not invited');
    const start = (who, players) => as(c, 'authenticated', who, 'select frame_lobby_start($1, $2)', [gid, { players, turn: players[0] }]);
    await assert.rejects(start(gantts, ['p-jared', 'gantt']), /only the host/);
    await assert.rejects(start(slyters, ['p-jared', 'p-megan']), /only the host/);
    await assert.rejects(start(host, ['p-jared', 'gantt', 'p-stuart']), /not the host and those who accepted/, 'Stuart was withdrawn');
    await assert.rejects(start(host, ['gantt']), /not the host and those who accepted/, 'the host plays');
    await assert.rejects(as(c, 'authenticated', gantts, 'select frame_lobby_cancel($1)', [gid]), /only the host/);
    await start(host, ['p-jared', 'gantt']);
    const { rows: [g] } = await c.query('select state, active from frame_games where id = $1', [gid]);
    assert.equal(g.active, true);
    assert.deepEqual(g.state, { players: ['p-jared', 'gantt'], turn: 'p-jared', startedBy: 'jared', host_person: 'p-jared' },
      'the game, with no lobby, invitations or host user left on it');
    await assert.rejects(as(c, 'authenticated', host, 'select frame_lobby_cancel($1)', [gid]), /no game is waiting/);
  }));

  test('the host is a player: any sign-in playing as them may start, never another household or person (00294)', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const phoneJ = await device(c, 'jared', 'p-jared'), patti = await device(c, 'gantt', 'p-patti'), gantts = await device(c, 'gantt');
    const emu = { ...emulator, sub: (await device(c, 'nash')).sub };
    const open = async (who, host, person, inv, own = []) => (await as(c, 'authenticated', who,
      `select frame_lobby_open('ghost', $1, 'jared', $2, $3, '{}', $4) gid`, [host, person, JSON.stringify(inv), JSON.stringify(own)])).rows[0].gid;
    const start = (who, gid, players) => as(c, 'authenticated', who, 'select frame_lobby_start($1, $2)', [gid, { players, turn: players[0] }]);
    // Opened on Jared's phone; another person's phone or household's frame may not start it, a second phone of his
    // may invite, and the emulator playing as him starts it.
    let gid = await open(phoneJ, 'p-jared', 'p-jared', [{ id: 'gantt', household: 'gantt' }]);
    await assert.rejects(start(patti, gid, ['p-jared', 'gantt']), /only the host/, 'another person\'s phone');
    await assert.rejects(start(gantts, gid, ['p-jared', 'gantt']), /only the host/, 'another household\'s frame');
    const phoneJ2 = await device(c, 'jared', 'p-jared');
    await as(c, 'authenticated', phoneJ2, 'select frame_lobby_invite($1, $2)', [gid, JSON.stringify([{ id: 'gantt', household: 'gantt' }])]);
    await start(emu, gid, ['p-jared', 'gantt']);
    assert.equal((await c.query(`select state ? 'lobby' w from frame_games where id = $1`, [gid])).rows[0].w, false);
    // Opened by the emulator as the Gantts' frame: the Gantts host it, so their own frame and Patti's phone may
    // invite and start it (00296), and no other household's sign-in may.
    await c.query('update frame_games set active = false where active');
    gid = await open(emu, 'gantt', '', [{ id: 'p-jared', household: 'jared' }], [{ id: 'gantt', household: 'gantt' }]);
    await assert.rejects(start(phoneJ, gid, ['gantt', 'p-jared']), /only the host/, 'another household\'s person');
    await as(c, 'authenticated', patti, 'select frame_lobby_invite($1, $2)', [gid, JSON.stringify([{ id: 'p-jared', household: 'jared' }])]);
    await start(patti, gid, ['gantt', 'p-jared']);
  }));

  test('cancelling a waiting game ends it, and its guest session', () => withRollback(async (c) => {
    const id = await seed(c);
    const { rows: [g] } = await c.query('select game_id from frame_guest_games where id = $1', [id]);
    const { rows: [u] } = await c.query('select host_user_id from frame_guest_games where id = $1', [id]);
    await as(c, 'authenticated', { ...phone, sub: u.host_user_id }, 'select frame_lobby_cancel($1)', [g.game_id]);
    assert.equal((await c.query('select active from frame_games where id = $1', [g.game_id])).rows[0].active, false);
    assert.equal((await row(c, id)).status, 'cancelled');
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

  test('only the server creates a guest session, on its host\'s waiting game', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const host = await device(c, 'jared', 'p-jared');
    const { rows: [{ gid }] } = await as(c, 'authenticated', host,
      `select frame_lobby_open('clue', 'p-jared', 'jared', 'p-jared', '[{"id":"nash","household":"nash"}]') gid`);
    const make = (who, user, game) => as(c, 'authenticated', who, `select frame_guest_create($1, $2, 'ih2', 'hh2') r`, [user, game]);
    await assert.rejects(make(host, host.sub, gid), /not the game server/);
    const other = await device(c, 'gantt');
    await assert.rejects(make(emulator, other.sub, gid), /no game of this host/, 'another user\'s waiting game');
    const { rows: [{ r }] } = await make(emulator, host.sub, gid);
    assert.equal(r.status, 'lobby');
    assert.equal(r.game_id, gid);
    const stored = await row(c, r.id);
    assert.deepEqual([stored.kind, stored.mode, stored.host_user_id, stored.host_player], ['clue', 'invite', host.sub, 'p-jared']);
    const { rows: [g] } = await c.query('select state from frame_games where id = $1', [gid]);
    assert.equal(g.state.guest_session_id, r.id);
    await assert.rejects(make(emulator, host.sub, gid), /already invited/);
    await c.query('update frame_games set active = false where active');
    const { rows: [{ tid }] } = await as(c, 'authenticated', host,
      `select frame_lobby_open('telephone', 'p-jared', 'jared', 'p-jared', '[]') tid`);
    const { rows: [{ r: t }] } = await as(c, 'authenticated', emulator, `select frame_guest_create($1, $2, 'ih3', 'hh3') r`, [host.sub, tid]);
    assert.equal((await row(c, t.id)).kind, 'telephone', 'the drawing chain game takes guests too (00332)');
  }));

  test('a phone of the household whose frame opened the waiting game may invite guests to it (00296)', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const gantts = await device(c, 'gantt'), patti = await device(c, 'gantt', 'p-patti'), jared = await device(c, 'jared', 'p-jared');
    const { rows: [{ gid }] } = await as(c, 'authenticated', gantts,
      `select frame_lobby_open('clue', 'gantt', 'gantt', '', '[{"id":"nash","household":"nash"}]', '{}', '[{"id":"gantt","household":"gantt"}]') gid`);
    const make = (user) => as(c, 'authenticated', emulator, `select frame_guest_create($1, $2, 'ih3', 'hh3') r`, [user, gid]);
    await assert.rejects(make(jared.sub), /no game of this host/, 'another household\'s phone');
    const { rows: [{ r }] } = await make(patti.sub);
    const stored = await row(c, r.id);
    assert.deepEqual([stored.host_user_id, stored.host_player, stored.host_person], [patti.sub, 'gantt', '']);
  }));

  test('a photo a frame lands on, not apart, is broadcast to every guest session on a screen (00297)', () => withRollback(async (c) => {
    await c.query('update frame_games set active = false where active');
    const host = await device(c, 'jared', 'p-jared');
    const { rows: [{ gid }] } = await as(c, 'authenticated', host,
      `select frame_lobby_open('clue', 'p-jared', 'jared', 'p-jared', '[{"id":"nash","household":"nash"}]') gid`);
    const { rows: [{ r }] } = await as(c, 'authenticated', emulator, `select frame_guest_create($1, $2, 'ih4', 'hh4') r`, [host.sub, gid]);
    const sent = async () => (await c.query(
      `select payload->>'guid' guid from realtime.messages where topic = $1 and event = 'photo' order by inserted_at`,
      ['guest-session:' + r.id])).rows.map((m) => m.guid);
    const nash = { role: 'authenticated', app_metadata: { role: 'frame', frame: 'frame-nash' } };
    await as(c, 'authenticated', nash, "select frame_set_shown('g1', false)");
    await as(c, 'authenticated', nash, "select frame_set_shown('g1', false)");     // the same photo again: nothing
    await as(c, 'authenticated', nash, "select frame_set_shown('g2', true)");      // apart: nothing
    await as(c, 'authenticated', nash, "select frame_set_shown('g3', false)");
    assert.deepEqual(await sent(), ['g1', 'g3']);
  }));
});
