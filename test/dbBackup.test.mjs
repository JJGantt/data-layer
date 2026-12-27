// The daily database backup (db-backup/, backup.sh): one dump a day whichever machine makes it, proven before it counts,
// and the same dumps on both machines. Two folders stand in for the two machines, a small server for Supabase, a script
// for ssh, and another for the ops responder.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readArchive, verifyArchive, writeArchive, implausible, parseManifest } from '../db-backup/archive.mjs';
import { expired } from '../db-backup/keep.mjs';
import { between } from '../db-backup/day.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const ago = (n) => { const d = new Date(); d.setHours(12); d.setDate(d.getDate() - n); return dayOf(d); };
const TODAY = ago(0), nameOf = (day) => `supabase-${day}.tar.gz`;
const waitFor = async (f, ms = 15000) => { for (const t = Date.now(); !(await f());) { if (Date.now() - t > ms) throw new Error('waited too long'); await new Promise((r) => setTimeout(r, 20)); } };
const tmpdir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'db-backup-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// Supabase, as far as the backup sees it: the table list, rows by key or offset, the login accounts, app_settings.
async function supabase({ rowCap = 1000 } = {}) {
  const db = { tables: {}, pk: {}, settings: null, dumps: 0, hook: null };
  const server = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const u = new URL(req.url, 'http://x'), t = u.pathname.split('/').pop(), q = u.searchParams;
    const send = (status, v) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const special = await db.hook?.(req, t, q); if (special) return special === 'cut' ? req.socket.destroy() : send(...special);
    if (u.pathname === '/rest/v1/') {
      db.dumps++;
      const col = (c, k) => [c, k.includes(c) ? { description: 'Note: This is a Primary Key.<pk/>' } : {}];
      return send(200, { paths: { '/': {}, '/rpc/x': {}, ...Object.fromEntries(Object.keys(db.tables).map((n) => [`/${n}`, {}])) },
        definitions: Object.fromEntries(Object.entries(db.tables).map(([n, rows]) => [n, { properties: Object.fromEntries(Object.keys(rows[0] || { id: 0 }).map((c) => col(c, db.pk[n] ?? ['id']))) }])) });
    }
    if (t === 'users') return send(200, { users: q.get('page') === '1' ? [{ id: 'u1' }] : [] });
    if (t === 'app_settings') {
      if (req.method === 'GET') return send(200, db.settings === null ? [] : [{ value: db.settings }]);
      const { value } = JSON.parse(body);
      if (req.method === 'POST') { if (db.settings !== null) return send(409, {}); db.settings = value; return send(201, [{ value }]); }
      if (q.get('value') !== `eq.${db.settings}`) return send(200, []);
      db.settings = value; return send(200, [{ value }]);
    }
    const order = (q.get('order') || '').split(',').filter(Boolean).map((o) => o.split('.')[0]);
    let rows = [...db.tables[t]].sort((a, b) => { for (const c of order) { if (a[c] < b[c]) return -1; if (a[c] > b[c]) return 1; } return 0; });
    if (q.has('or')) {   // (a.gt."1",and(a.eq."1",b.gt."2")): after the last key
      const last = Object.fromEntries([...q.get('or').matchAll(/(\w+)\.gt\.("(?:[^"\\]|\\.)*")/g)].map((m) => [m[1], JSON.parse(m[2])]));
      rows = rows.filter((r) => { for (const c of order) { const l = typeof r[c] === 'number' ? Number(last[c]) : last[c]; if (r[c] > l) return true; if (r[c] < l) return false; } return false; });
    }
    const from = Number(q.get('offset') || 0);
    send(200, rows.slice(from, from + Math.min(rowCap, Number(q.get('limit')))));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  db.url = `http://127.0.0.1:${server.address().port}`;
  db.claim = () => JSON.parse(db.settings);
  db.close = () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  return db;
}

async function world(t, opts) {
  const db = await supabase(opts), base = tmpdir(t);
  t.after(() => db.close());
  db.tables.notes = Array.from({ length: 2500 }, (_, i) => ({ id: i + 1, text: `línea ${i}\n"x"` }));
  const mac = path.join(base, 'mac'), pi = path.join(base, 'pi');
  fs.mkdirSync(mac); fs.mkdirSync(pi);
  const script = (name, text) => { const p = path.join(base, name); fs.writeFileSync(p, `#!/bin/bash\n${text}\n`, { mode: 0o755 }); return p; };
  const opsLog = path.join(base, 'ops.log');
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: base, TZ: 'America/New_York', DATA_LAYER_ENV: '/nonexistent',
    SUPABASE_URL: db.url, SUPABASE_KEY: 'test-not-a-key', BACKUP_WAITS_MS: '10,10', BACKUP_LEASE_MS: '2000', BACKUP_SPARE_BYTES: '0',
    OPS: script('ops', `echo "$*" >> '${opsLog}'`), BACKUP_PEER_DIR: pi,
    BACKUP_SSH: script('ssh', `[ -e '${base}/unplugged' ] && { echo 'ssh: connect: timed out' >&2; exit 255; }\nwhile [ "$1" = -o ]; do shift 2; done; shift; exec sh -c "$*"`) };
  const start = (me, extra = {}) => {
    const args = me === 'pi' ? ['--fallback', pi] : [mac];
    const child = spawn('/bin/bash', [path.join(ROOT, 'backup.sh'), ...args], { env: { ...env, BACKUP_AS: me, ...extra }, detached: true });
    let out = ''; child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
    const ended = new Promise((r) => child.on('close', (code) => r({ code, out })));
    return { ended, kill: () => { process.kill(-child.pid, 'SIGKILL'); return ended; } };
  };
  return { db, base, mac, pi, start, run: (me, extra) => start(me, extra).ended,
    dumps: (d) => fs.readdirSync(d).filter((f) => f.startsWith('supabase-')).sort(),
    ops: () => (fs.existsSync(opsLog) ? fs.readFileSync(opsLog, 'utf8').trim().split('\n') : []),
    unplug: (on) => (on ? fs.writeFileSync(path.join(base, 'unplugged'), '') : fs.rmSync(path.join(base, 'unplugged'))) };
}
async function oldDump(dir, day, tables = { notes: 2500 }) {
  const rows = Object.values(tables).reduce((a, b) => a + b, 0);
  await writeArchive(path.join(dir, nameOf(day)), [
    ...Object.entries(tables).map(([n, c]) => ({ name: `./${n}.jsonl`, text: '{}\n'.repeat(c) })),
    { name: './_manifest.txt', text: `supabase backup ${day}\nproject x\n${Object.keys(tables).length} tables, ${rows} rows\n\n${Object.entries(tables).map((e) => e.join('\t')).join('\n')}\n` }]);
}

describe('the daily database backup', { concurrency: 4 }, () => {
  test('a dump holds every row of every table exactly, whatever the key and the page size, and tar can open it', async (t) => {
    const w = await world(t, { rowCap: 300 });
    w.db.tables.pair = Array.from({ length: 900 }, (_, i) => ({ a: `k"${i % 7}\\`, b: i, big: 'x'.repeat(i % 50 === 0 ? 20000 : 5) }));
    w.db.pk.pair = ['a', 'b'];
    w.db.tables.keyless = Array.from({ length: 700 }, (_, i) => ({ v: `v${pad(i)}` })); w.db.pk.keyless = [];
    w.db.tables.empty = [];
    const r = await w.run('mac');
    assert.equal(r.code, 0, r.out);
    const file = path.join(w.mac, nameOf(TODAY));
    const v = await verifyArchive(file);
    assert.deepEqual([...v.tables], [['empty', 0], ['keyless', 700], ['notes', 2500], ['pair', 900]]);
    assert.equal(v.users, 1);
    const out = path.join(w.base, 'out'); fs.mkdirSync(out);
    await promisify(execFile)('tar', ['xzf', file, '-C', out]);
    for (const [name, rows] of Object.entries(w.db.tables)) {
      const got = fs.readFileSync(path.join(out, `${name}.jsonl`), 'utf8').split('\n').filter(Boolean).sort();
      assert.deepEqual(got, rows.map((x) => JSON.stringify(x)).sort(), name);
    }
    assert.equal(fs.statSync(file).mode & 0o077, 0, 'only its owner may read a dump');
    assert.deepEqual(w.dumps(w.pi), [nameOf(TODAY)], 'and the Pi has it too');
    assert.equal(w.db.claim().dump.rows, 4100);
    assert.deepEqual(w.ops(), []);
  });

  test('the Pi leaves a day the MacBook made alone, and says nothing', async (t) => {
    const w = await world(t);
    assert.equal((await w.run('mac')).code, 0);
    const r = await w.run('pi');
    assert.equal(r.code, 0, r.out);
    assert.equal(w.db.dumps, 1);
    assert.deepEqual(w.ops(), []);
  });

  test('with the MacBook away the Pi makes the dump and reports it; back again, the MacBook copies it and makes none', async (t) => {
    const w = await world(t);
    for (let n = 1; n <= 15; n++) await oldDump(w.mac, ago(n));
    for (let n = 1; n <= 15; n++) fs.copyFileSync(path.join(w.mac, nameOf(ago(n))), path.join(w.pi, nameOf(ago(n))));
    fs.writeFileSync(path.join(w.pi, 'water-temp.log'), 'keep'); fs.mkdirSync(path.join(w.pi, '.work-2026-11-03'));
    const r = await w.run('pi');
    assert.equal(r.code, 0, r.out);
    assert.equal(w.ops().length, 1);
    assert.match(w.ops()[0], /^error supabase-backup pi is making today's database backup because the other machine did not/);
    const back = await w.run('mac');
    assert.equal(back.code, 0, back.out);
    assert.equal(w.db.dumps, 1, 'one dump for the day');
    assert.deepEqual(w.dumps(w.mac), w.dumps(w.pi));
    assert.deepEqual(fs.readFileSync(path.join(w.mac, nameOf(TODAY))), fs.readFileSync(path.join(w.pi, nameOf(TODAY))));
    assert.ok(fs.existsSync(path.join(w.pi, 'water-temp.log')) && fs.existsSync(path.join(w.pi, '.work-2026-11-03')), 'nothing but expired dumps is deleted');
  });

  test('both starting at once make one dump', async (t) => {
    const w = await world(t);
    const [a, b] = await Promise.all([w.run('mac'), w.run('pi')]);
    assert.deepEqual([a.code, b.code], [0, 0], a.out + b.out);
    assert.equal(w.db.dumps, 1);
  });

  test('a machine that claims the day and dies does not cost it: the other waits out the claim and makes the dump', async (t) => {
    const w = await world(t);
    let stuck = true; w.db.hook = (req, n) => (n === 'notes' && stuck ? new Promise(() => {}) : null);
    const dead = w.start('mac');
    await waitFor(() => w.db.dumps === 1);
    await dead.kill(); stuck = false;
    const r = await w.run('pi');
    assert.equal(r.code, 0, r.out);
    assert.equal(w.db.claim().by, 'pi');
    await verifyArchive(path.join(w.pi, nameOf(TODAY)));
    assert.match(w.ops()[0], /mac started one and was last heard from at/);
    assert.deepEqual(w.dumps(w.mac), [], 'the dead run left nothing that looks like a dump');
  });

  test('a dump that takes longer than the claim lasts keeps the claim', async (t) => {
    const w = await world(t);
    for (let i = 0; i < 16; i++) w.db.tables[`t${pad(i)}`] = [{ id: 1 }];
    w.db.hook = async (req, n) => { if (/^t\d/.test(n)) await new Promise((r) => setTimeout(r, 75)); return null; };
    const mac = w.start('mac'); await waitFor(() => w.db.dumps === 1);
    const pi = await w.run('pi'), m = await mac.ended;
    assert.deepEqual([m.code, pi.code], [0, 0], m.out + pi.out);
    assert.equal(w.db.dumps, 1);
    assert.equal(w.db.claim().by, 'mac');
  });

  test('a machine that slept through its claim gives way to the one that took over, and ends with its copy', async (t) => {
    const w = await world(t);
    let hold; const held = new Promise((r) => (hold = r)); let first = true;
    w.db.hook = async (req, n) => { if (n === 'notes' && first) { first = false; await held; } return null; };
    const mac = w.start('mac'); await waitFor(() => !first);
    const pi = await w.run('pi'); assert.equal(pi.code, 0, pi.out);
    hold();
    const m = await mac.ended;
    assert.equal(m.code, 0, m.out);
    assert.match(m.out, /took over/);
    assert.equal(w.db.claim().by, 'pi');
    assert.deepEqual(fs.readFileSync(path.join(w.mac, nameOf(TODAY))), fs.readFileSync(path.join(w.pi, nameOf(TODAY))));
  });

  test('a failed dump leaves the older ones alone, frees the day at once, and fails the run', async (t) => {
    const w = await world(t);
    await oldDump(w.mac, ago(1));
    w.db.hook = (req, n) => (n === 'notes' ? [400, { message: 'no' }] : null);
    const r = await w.run('mac');
    assert.notEqual(r.code, 0);
    assert.equal(w.db.claim().state, 'failed');
    assert.deepEqual(w.dumps(w.mac), [nameOf(ago(1))]);
    assert.deepEqual(fs.readdirSync(w.mac).filter((f) => f.startsWith('.dump')), []);
    w.db.hook = null;
    const pi = await w.run('pi');
    assert.equal(pi.code, 0, pi.out);
    assert.doesNotMatch(pi.out, /looking again/, 'no waiting for a claim that was given up');
    assert.match(w.ops().at(-1), /mac failed: notes: HTTP 400/);
  });

  test('a dropped connection and a page the database cannot finish are asked for again, the page smaller', async (t) => {
    const w = await world(t);
    const asked = []; let bad = 2;
    w.db.hook = (req, n, q) => { if (n !== 'notes') return null; asked.push(Number(q.get('limit'))); return bad-- > 0 ? (bad ? 'cut' : [500, { code: '57014' }]) : null; };
    const r = await w.run('mac');
    assert.equal(r.code, 0, r.out);
    assert.ok(asked[1] < asked[0] && asked[2] < asked[1], asked.slice(0, 3).join());
    assert.equal((await verifyArchive(path.join(w.mac, nameOf(TODAY)))).tables.get('notes'), 2500);
  });

  test('row counts that make no sense are reported, and then nothing is dropped anywhere', async (t) => {
    const w = await world(t);
    for (let n = 1; n <= 16; n++) await oldDump(w.mac, ago(n), { notes: 2500, sets: 3000 });
    w.db.tables.sets = [];
    const r = await w.run('mac');
    assert.equal(r.code, 0, r.out);
    assert.match(w.ops()[0], /implausible row counts.*sets had 3000 rows and is empty/);
    assert.equal(w.dumps(w.mac).length, 17);
    assert.deepEqual(w.dumps(w.pi), w.dumps(w.mac));
  });

  test('days no machine made a dump are reported by the next one made', async (t) => {
    const w = await world(t);
    w.db.settings = JSON.stringify({ day: ago(3), state: 'done', by: 'mac', dump: { file: nameOf(ago(3)), bytes: 1 } });
    w.db.hook = (req, n) => (n === 'notes' ? [400, {}] : null);
    assert.notEqual((await w.run('mac')).code, 0);
    w.db.hook = null;
    assert.equal((await w.run('mac')).code, 0);
    assert.deepEqual(w.ops(), [`error supabase-backup no machine made a database backup on some days ${ago(2)}, ${ago(1)}`]);
  });

  test('a dump lost or damaged on the machine that made it is made again', async (t) => {
    const w = await world(t); w.unplug(true);
    await w.run('mac');
    const f = path.join(w.mac, nameOf(TODAY));
    fs.rmSync(f);
    assert.equal((await w.run('mac')).code, 0);
    assert.equal(w.db.dumps, 2);
    fs.truncateSync(f, 500);
    assert.equal((await w.run('mac')).code, 0);
    assert.equal(w.db.dumps, 3);
    await verifyArchive(f);
  });

  test('a Pi that cannot be reached is an occurrence, and an error on the third day; the dump still counts', async (t) => {
    const w = await world(t); w.unplug(true);
    assert.equal((await w.run('mac')).code, 0);
    assert.equal((await w.run('mac')).code, 0);
    assert.deepEqual(w.ops().map((l) => l.split(' ')[0]), ['occurrence', 'occurrence']);
    fs.writeFileSync(path.join(w.mac, '.mirror-failures'), `${ago(2)}\n${ago(1)}\n`);
    await w.run('mac');
    assert.match(w.ops().at(-1), /^error/);
    w.unplug(false);
    await w.run('mac');
    assert.deepEqual(w.dumps(w.pi), [nameOf(TODAY)]);
    assert.ok(!fs.existsSync(path.join(w.mac, '.mirror-failures')));
  });

  test('a damaged copy on the other machine is not taken, and two different files of one day fail the run', async (t) => {
    const w = await world(t);
    await w.run('mac');
    await oldDump(w.pi, ago(2)); fs.truncateSync(path.join(w.pi, nameOf(ago(2))), 60);
    assert.notEqual((await w.run('mac')).code, 0);
    assert.deepEqual(w.dumps(w.mac), [nameOf(TODAY)]);
    await oldDump(w.mac, ago(2));
    const r = await w.run('mac');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /bytes here and 60 on pi/);
  });

  test('too little disk refuses the dump before it starts', async (t) => {
    const w = await world(t);
    const r = await w.run('mac', { BACKUP_SPARE_BYTES: '1e18' });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /not enough disk/);
    assert.equal(w.db.dumps, 0);
  });

  test('retention keeps every 1st and the latest 14 of the rest, and looks at nothing else', () => {
    const names = ['2026-10-01', '2026-11-01', ...Array.from({ length: 20 }, (_, i) => `2026-12-${pad(i + 1)}`)].map(nameOf);
    assert.deepEqual(expired([...names, 'water-temp.log', '.mirror-failures']), ['02', '03', '04', '05', '06'].map((d) => nameOf(`2026-12-${d}`)));
    assert.deepEqual(expired(names.slice(0, 10)), []);
  });

  test('an archive cut short, altered, or not matching its manifest is refused', async (t) => {
    const dir = tmpdir(t);
    await oldDump(dir, '2026-01-02', { a: 50, b: 0 });
    const f = path.join(dir, nameOf('2026-01-02')), whole = fs.readFileSync(f);
    await verifyArchive(f);
    fs.writeFileSync(f, whole.subarray(0, whole.length - 20)); await assert.rejects(verifyArchive(f));
    const flipped = Buffer.from(whole); flipped[60] ^= 0xff; fs.writeFileSync(f, flipped); await assert.rejects(verifyArchive(f));
    const say = (n) => `supabase backup\nproject x\n1 tables, ${n} rows\n\na\t${n}\n`;
    for (const entries of [[{ name: './a.jsonl', text: '{}\n' }, { name: './_manifest.txt', text: say(2) }], [{ name: './_manifest.txt', text: say(0) }],
      [{ name: './a.jsonl', text: '{"x\n' }, { name: './_manifest.txt', text: say(1) }], [{ name: './a.jsonl', text: '{}\n' }]]) {
      await writeArchive(f, entries); await assert.rejects(verifyArchive(f));
    }
  });

  test('ordinary pruning is not implausible; an emptied or missing table and a shrunken database are', () => {
    const m = (o) => ({ tables: new Map(Object.entries(o)), total: Object.values(o).reduce((a, b) => a + b, 0) });
    assert.deepEqual(implausible(m({ big: 9000, a: 1000, b: 50 }), m({ big: 9100, a: 480, b: 0 })), []);
    assert.equal(implausible(m({ big: 9000, a: 150 }), m({ big: 9000, a: 0 })).length, 1);
    assert.equal(implausible(m({ big: 9000, a: 150 }), m({ big: 9000 })).length, 1);
    assert.equal(implausible(m({ big: 9000 }), m({ big: 8000 })).length, 1);
    assert.deepEqual(between('2026-12-30', '2027-01-02'), ['2026-12-31', '2027-01-01']);
    assert.throws(() => parseManifest('nothing'));
  });

  test('an archive made by tar, as every dump before this was, reads the same', async (t) => {
    const dir = tmpdir(t), src = path.join(dir, 'src'); fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'a.jsonl'), '{"x":1}\n{"x":2}\n'); fs.writeFileSync(path.join(src, 'b.jsonl'), '');
    fs.writeFileSync(path.join(src, '_manifest.txt'), 'supabase backup\nproject x\n2 tables, 2 rows\n\na\t2\nb\t0\n');
    const f = path.join(dir, 'x.tar.gz');
    await promisify(execFile)('tar', ['czf', f, '-C', src, '.']);
    assert.equal((await verifyArchive(f)).total, 2);
    assert.equal((await readArchive(f, { parse: false })).files.get('a.jsonl'), 2);
  });
});
