// The rented Mac's session login (migration 00403). Its hosting company has admin on it, so these are written as
// attacks: what the login may do, and everything beyond that being refused by the database itself.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withRollback } from './db.mjs';

const svc = (name) => ({ role: 'authenticated', app_metadata: { role: 'service', svc: name } });
const HOST = svc('rented-desk');
const OTHERS = {
  'the frame login on the same Mac': svc('frame-mac'),
  'a frame': { role: 'authenticated', app_metadata: { role: 'frame', frame: 'x' } },
  'a user claiming it in user_metadata': { role: 'authenticated', app_metadata: {}, user_metadata: { role: 'service', svc: 'rented-desk' } },
};

/** Run as a signed-in user; what it wrote stays for the rest of the test, and a refusal leaves the test usable. */
async function as(c, claims, sql, params = []) {
  await c.query('savepoint a');
  await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  await c.query('set local role authenticated');
  try {
    const r = await c.query(sql, params);
    await c.query('reset role');
    await c.query('release savepoint a');
    return r;
  } catch (e) {
    await c.query('rollback to savepoint a');
    throw e;
  }
}
const mode = (c, v) => c.query("update app_settings set value = $1 where key = 'rented_desk'", [v]);
async function command(c, kind, payload, { status = 'pending', token = randomUUID(), claimed = null } = {}) {
  const id = randomUUID();
  await c.query('savepoint i');
  try {
    await c.query('insert into desk_commands (id, kind, payload, status, token, claimed_by) values ($1,$2,$3,$4,$5,$6)',
      [id, kind, payload, status, token, claimed]);
  } catch (e) { await c.query('rollback to savepoint i'); throw e; }
  return id;
}
const OPEN = { target: 'rented', name: 'non-local-frame', path: '/x', label: 'Fix a drawing', prompt: 'please fix it', model: 'opus' };
const rowId = (id) => `hub-non-local-frame-${id}`;
const row = async (c, table, id) => (await c.query(`select * from ${table} where id = $1`, [id])).rows[0];

/** A session running there, opened and claimed the ordinary way. */
async function session(c) {
  await mode(c, 'on');
  const id = await command(c, 'open_session', OPEN);
  await as(c, HOST, 'select * from rented_desk_claim()');
  await as(c, HOST, 'select rented_desk_session($1, true, true)', [id]);
  return id;
}

describe('the switch', () => {
  test('it starts off, and off refuses every command for that machine', () => withRollback(async (c) => {
    assert.equal((await c.query('select rented_desk_mode() m')).rows[0].m, 'off');
    await assert.rejects(command(c, 'open_session', OPEN), /switched off/);
  }));
  test('turned off again, the host is given nothing that was waiting', () => withRollback(async (c) => {
    await mode(c, 'on');
    await command(c, 'open_session', OPEN);
    await mode(c, 'off');
    assert.equal((await as(c, HOST, 'select * from rented_desk_claim()')).rowCount, 0);
  }));
  test('the host can neither read nor turn the switch', () => withRollback(async (c) => {
    await assert.rejects(as(c, HOST, 'select rented_desk_mode()'), /permission denied/);
    await assert.rejects(as(c, HOST, "update app_settings set value = 'on' where key = 'rented_desk'"), /permission denied/);
  }));
  test('commands for the other machines are untouched by it', () => withRollback(async (c) => {
    for (const target of ['pi', 'mac', 'fly', undefined]) {
      await command(c, 'open_session', { ...OPEN, name: 'health', label: 'Incident: x', target }, { token: null });
    }
    await command(c, 'resume_mirrored', { target: 'pi', claude_session_id: 'abc' });
    assert.equal((await c.query('select 1 from rented_desk_bell')).rowCount, 0);
  }));
});

describe('what may be sent there', () => {
  const refused = [
    ['another repo', 'open_session', { ...OPEN, name: 'data-layer' }, /non-local-frame only/],
    ['no repo', 'open_session', { ...OPEN, name: 'root' }, /non-local-frame only/],
    ['incident work', 'open_session', { ...OPEN, label: 'Incident: the frame is down' }, /incident/],
    ['incident work, lower case', 'open_session', { ...OPEN, label: ' incident: x' }, /incident/],
    ['a Codex session', 'open_session', { ...OPEN, agent: 'codex' }, /Claude sessions only/],
    ['attached pictures', 'open_session', { ...OPEN, attachments: ['a.jpg'] }, /attachments/],
    ['a conversation from another machine', 'resume_mirrored', { target: 'rented', claude_session_id: 'x', repo: 'non-local-frame' }, /does not take/],
    ['an evacuation', 'evacuate', { target: 'rented', machine: 'mac' }, /does not take/],
    ['a transfer', 'transfer_session', { target: 'rented', session: 'x' }, /does not take/],
  ];
  for (const [what, kind, payload, why] of refused) {
    test(`refused: ${what}`, () => withRollback(async (c) => {
      await mode(c, 'on');
      await assert.rejects(command(c, kind, payload), why);
    }));
  }
  test('refused: an unsigned command', () => withRollback(async (c) => {
    await mode(c, 'on');
    await assert.rejects(command(c, 'open_session', OPEN, { token: null }), /unsigned/);
  }));
  test("refused: words for another machine's session, and a command re-aimed there after it was written", () => withRollback(async (c) => {
    await mode(c, 'on');
    await c.query("insert into desk_sessions (id, worker, repo) values ('hub-x', 'pi-desk', 'non-local-frame')");
    await assert.rejects(command(c, 'follow_up', { target: 'rented', session: 'hub-x', prompt: 'hi' }), /not on the rented Mac/);
    const id = await command(c, 'open_session', { target: 'pi', name: 'health' });
    await assert.rejects(c.query('update desk_commands set payload = $1 where id = $2', [{ target: 'rented', name: 'health' }, id]), /non-local-frame only/);
  }));
  test('a conversation held there cannot be resumed on another machine', () => withRollback(async (c) => {
    const id = await session(c);
    for (const target of ['pi', 'mac', 'fly']) {
      await assert.rejects(command(c, 'resume_mirrored', { target, claude_session_id: id, repo: 'non-local-frame' }), /does not move/);
    }
  }));
});

describe('what its login can do', () => {
  test('take its commands once, answer them, run a session and beat', () => withRollback(async (c) => {
    await mode(c, 'on');
    const id = await command(c, 'open_session', OPEN);
    assert.deepEqual((await as(c, HOST, 'select command_id from rented_desk_bell')).rows, [{ command_id: id }]);
    const got = (await as(c, HOST, 'select * from rented_desk_claim()')).rows;
    assert.deepEqual(got.map((r) => [r.id, r.kind, r.payload]), [[id, 'open_session', OPEN]]);
    assert.equal((await as(c, HOST, 'select * from rented_desk_claim()')).rowCount, 0);

    await as(c, HOST, 'select rented_desk_session($1, true, true)', [id]);
    let s = await row(c, 'desk_sessions', rowId(id));
    assert.deepEqual([s.worker, s.repo, s.label, s.prompt, s.claude_session_id, s.working, s.status],
      ['rented-desk', 'non-local-frame', OPEN.label, OPEN.prompt, id, true, 'resident']);
    assert.equal((await as(c, HOST, "select rented_desk_finish($1, true, 'launched') ok", [id])).rows[0].ok, true);
    assert.equal((await row(c, 'desk_commands', id)).status, 'done');

    await as(c, HOST, "select rented_desk_session($1, true, false, $1, 'It is fixed.')", [id]);
    s = await row(c, 'desk_sessions', rowId(id));
    assert.deepEqual([s.working, s.last_reply, s.last_prompt], [false, 'It is fixed.', OPEN.prompt]);
    const turns = (await c.query('select prompt, reply from desk_turns where conversation = $1', [id])).rows;
    assert.deepEqual(turns, [{ prompt: OPEN.prompt, reply: 'It is fixed.' }]);

    const f = await command(c, 'follow_up', { target: 'rented', session: rowId(id), prompt: 'and the other one' });
    await as(c, HOST, 'select * from rented_desk_claim()');
    await as(c, HOST, "select rented_desk_session($1, true, false, $2, 'Both are.')", [id, f]);
    assert.equal((await row(c, 'desk_sessions', rowId(id))).last_prompt, 'and the other one');

    await as(c, HOST, 'select rented_desk_session($1, false, false)', [id]);
    assert.equal((await row(c, 'desk_sessions', rowId(id))).status, 'evicted');
    assert.deepEqual((await as(c, HOST, 'select session, resident from rented_desk_sessions()')).rows, [{ session: id, resident: false }]);

    await as(c, HOST, "select rented_desk_beat(1, 12, '2027-01-20T08:00:00.500Z')");
    const info = async () => (await c.query("select info from worker_presence where worker = 'rented-desk'")).rows[0].info;
    assert.deepEqual(await info(), { host: 'mac-rented', sessions: 1, mem_pct: 12, codex: false, login_expires_at: '2027-01-20T08:00:00.500Z' });
    await as(c, HOST, 'select rented_desk_beat(1, 12)');
    assert.equal((await info()).login_expires_at, null);   // no login there
  }));
  test('add a bundle to its own bucket', () => withRollback(async (c) => {
    await as(c, HOST, "insert into storage.objects (bucket_id, name) values ('rented-desk', 's/abc.bundle')");
  }));
});

describe('what its login cannot do', () => {
  const direct = [
    ['write a command', `insert into desk_commands (kind, payload) values ('open_session', '{"target":"pi"}')`],
    ['write a command for itself', `insert into desk_commands (kind, payload) values ('open_session', '{"target":"rented"}')`],
    ['read commands', 'select 1 from desk_commands'],
    ['change a command', "update desk_commands set status = 'pending'"],
    ['delete commands', 'delete from desk_commands'],
    ['read sessions', 'select 1 from desk_sessions'],
    ['write a session', "insert into desk_sessions (id, worker, repo) values ('x', 'pi-desk', 'health')"],
    ['change a session', "update desk_sessions set status = 'transferred'"],
    ['read turns', 'select 1 from desk_turns'],
    ['read dead letters', 'select 1 from desk_dead_letters'],
    ['post in his conversation', "insert into voice_messages (role, text) values ('user', 'x')"],
    ['beat as another machine', "insert into worker_presence (worker) values ('desk')", /row-level security/],
    ['ring its own bell', `insert into rented_desk_bell (command_id) values ('${randomUUID()}')`],
    ['read his lists', 'select 1 from list_items'],
  ];
  for (const [what, sql, why = /permission denied/] of direct) {
    test(what, () => withRollback(async (c) => { await assert.rejects(as(c, HOST, sql), why); }));
  }
  test('read any transcript, clip or shared picture, or read, change or delete what it added itself', () => withRollback(async (c) => {
    await c.query("insert into storage.buckets (id, name) values ('transcripts','transcripts'), ('voice-clips','voice-clips'), ('shared-images','shared-images'), ('non-local-frame','non-local-frame') on conflict do nothing");
    for (const b of ['transcripts', 'voice-clips', 'shared-images', 'rented-desk']) {
      await c.query('insert into storage.objects (bucket_id, name) values ($1, $2)', [b, 'one']);
    }
    assert.equal((await as(c, HOST, 'select 1 from storage.objects')).rowCount, 0);
    assert.equal((await as(c, HOST, "update storage.objects set name = 'two'")).rowCount, 0);
    for (const b of ['transcripts', 'voice-clips', 'shared-images', 'non-local-frame']) {
      await assert.rejects(as(c, HOST, 'insert into storage.objects (bucket_id, name) values ($1, $2)', [b, 'x']), /row-level security/);
    }
  }));
  test("take or answer another machine's command", () => withRollback(async (c) => {
    await mode(c, 'on');
    const pending = await command(c, 'open_session', { target: 'pi', name: 'health' });
    const running = await command(c, 'open_session', { target: 'mac', name: 'health' }, { status: 'running', claimed: 'desk' });
    assert.equal((await as(c, HOST, 'select * from rented_desk_claim()')).rowCount, 0);
    for (const id of [pending, running]) {
      assert.equal((await as(c, HOST, "select rented_desk_finish($1, true, 'x') ok", [id])).rows[0].ok, false);
    }
    assert.equal((await row(c, 'desk_commands', pending)).status, 'pending');
    assert.equal((await row(c, 'desk_commands', running)).status, 'running');
  }));
  test("open or change a session through another machine's command", () => withRollback(async (c) => {
    await mode(c, 'on');
    const id = await command(c, 'open_session', { target: 'pi', name: 'health', prompt: 'secret' }, { status: 'running', claimed: 'pi-desk' });
    await c.query("insert into desk_sessions (id, worker, repo, claude_session_id) values ($1, 'pi-desk', 'non-local-frame', $2)", [rowId(id), id]);
    await assert.rejects(as(c, HOST, 'select rented_desk_session($1, false, false)', [id]), /no session of the rented Mac/);
    assert.equal((await row(c, 'desk_sessions', rowId(id))).status, 'resident');
  }));
  test("copy another machine's words into its own session by naming their command", () => withRollback(async (c) => {
    const id = await session(c);
    const secret = await command(c, 'follow_up', { target: 'pi', session: 'hub-x', prompt: 'secret' }, { status: 'done', claimed: 'pi-desk' });
    await as(c, HOST, "select rented_desk_session($1, true, false, $2, 'r')", [id, secret]);
    assert.equal((await row(c, 'desk_sessions', rowId(id))).last_prompt, null);
  }));
  test('answer in the form that sends its sender on to another machine', () => withRollback(async (c) => {
    await mode(c, 'on');
    const id = await command(c, 'open_session', OPEN);
    await as(c, HOST, 'select * from rented_desk_claim()');
    await as(c, HOST, "select rented_desk_finish($1, true, 'handed to the Mac as 123')", [id]);
    assert.equal((await row(c, 'desk_commands', id)).detail, 'rented Mac: handed to the Mac as 123');
    assert.equal((await as(c, HOST, "select rented_desk_finish($1, false, 'again') ok", [id])).rows[0].ok, false);
  }));
});

describe('no other login reaches it', () => {
  for (const [who, claims] of Object.entries(OTHERS)) {
    test(who, () => withRollback(async (c) => {
      const id = await session(c);
      for (const sql of ['select * from rented_desk_claim()', `select rented_desk_finish('${id}', true, 'x')`,
        `select rented_desk_session('${id}', false, false)`, 'select * from rented_desk_sessions()', 'select rented_desk_beat(0)']) {
        await assert.rejects(as(c, claims, sql), /permission denied/, sql);
      }
      assert.equal((await as(c, claims, 'select 1 from rented_desk_bell')).rowCount, 0);
      await assert.rejects(as(c, claims, "insert into storage.objects (bucket_id, name) values ('rented-desk', 'x')"), /row-level security/);
    }));
  }
  test('the publishable key alone', () => withRollback(async (c) => {
    for (const sql of ['select * from rented_desk_claim()', 'select rented_desk_beat(0)', 'select 1 from rented_desk_bell']) {
      await c.query('savepoint s');
      await c.query('set local role anon');
      await assert.rejects(c.query(sql), /permission denied/);
      await c.query('rollback to savepoint s');
    }
  }));
});
