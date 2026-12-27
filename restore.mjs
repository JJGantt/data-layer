// Load a backup.mjs tarball into a database whose schema the migrations have already built.
//
//   node restore.mjs <supabase-YYYY-MM-DD.tar.gz | extracted dir> <database url> [--into <host>]
//
// A local database is restored into without more ado. Any other host must be named again with --into,
// because every table in the backup is EMPTIED before it is loaded.
//
// What a plain "insert the rows" misses, each of which loses or changes data:
//   - triggers reject rows (list_items, sets, desk_commands) and write rows of their own, so they are off
//     for the load (session_replication_role = replica; needs a role allowed to set it);
//   - the migrations seed rows the backup also holds, so every table is emptied first;
//   - identity and generated columns: ids are written as backed up, generated ones left to the database;
//   - sequences are moved past the highest id loaded, or the first new insert collides;
//   - the two views in the backup are skipped;
//   - login accounts are recreated with their ids (three tables reference them) but WITHOUT passwords,
//     which the backup does not hold: each login is set a new password afterwards.
// Not restored, because no backup holds them: Storage files, the vault secret `ops_token`, edge-function
// secrets and dashboard settings.
import { createReadStream, readFileSync, existsSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const q = (s) => `"${String(s).replace(/"/g, '""')}"`;

async function* batches(file, size = 1000) {
  let buf = [];
  for await (const line of createInterface({ input: createReadStream(file) })) {
    if (!line) continue;
    buf.push(line);
    if (buf.length >= size) { yield buf; buf = []; }
  }
  if (buf.length) yield buf;
}

/**
 * Restore `dir` (an extracted backup) through `client` (a connected pg client), inside the caller's
 * transaction if there is one. Throws when a table in the backup is missing from the schema or ends with a
 * different number of rows than its file. Returns { tables, rows, skipped, users }.
 */
export async function restoreInto(client, dir) {
  const manifest = readFileSync(path.join(dir, '_manifest.txt'), 'utf8').split('\n')
    .filter((l) => l.includes('\t')).map((l) => l.split('\t')[0]);
  const kinds = Object.fromEntries((await client.query(
    "select relname, relkind from pg_class where relnamespace = 'public'::regnamespace")).rows.map((r) => [r.relname, r.relkind]));
  const missing = manifest.filter((t) => !kinds[t]);
  if (missing.length) throw new Error(`in the backup but not in this schema (apply the migrations first): ${missing.join(', ')}`);
  const tables = manifest.filter((t) => kinds[t] === 'r' || kinds[t] === 'p');
  const skipped = manifest.filter((t) => !tables.includes(t));

  const attrs = (await client.query(`select c.relname t, a.attname col from pg_attribute a join pg_class c on c.oid = a.attrelid
     where c.relnamespace = 'public'::regnamespace and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' order by a.attnum`)).rows;

  await client.query('set session_replication_role = replica');
  try {
    const users = await restoreUsers(client, dir);
    if (tables.length) await client.query(`truncate ${tables.map((t) => `public.${q(t)}`).join(', ')}`);
    let rows = 0;
    for (const t of tables) {
      const cols = attrs.filter((a) => a.t === t).map((a) => q(a.col)).join(', ');
      let n = 0;
      for await (const b of batches(path.join(dir, `${t}.jsonl`))) {
        await client.query(`insert into public.${q(t)} (${cols}) overriding system value
          select ${cols} from jsonb_populate_recordset(null::public.${q(t)}, $1::jsonb)`, [`[${b.join(',')}]`]);
        n += b.length;
      }
      const have = Number((await client.query(`select count(*) n from public.${q(t)}`)).rows[0].n);
      if (have !== n) throw new Error(`${t}: the backup has ${n} rows and ${have} are in the table`);
      rows += n;
    }
    // Every sequence a column owns moves past the highest value loaded.
    for (const s of (await client.query(`select s.relname seq, t.relname tbl, a.attname col from pg_depend d
        join pg_class s on s.oid = d.objid and s.relkind = 'S' join pg_class t on t.oid = d.refobjid
        join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
        where t.relnamespace = 'public'::regnamespace and d.deptype in ('a', 'i')`)).rows) {
      if (!tables.includes(s.tbl)) continue;
      await client.query(`select setval('public.${q(s.seq)}', greatest((select max(${q(s.col)}) from public.${q(s.tbl)}), 1),
        (select max(${q(s.col)}) is not null from public.${q(s.tbl)}))`);
    }
    return { tables: tables.length, rows, skipped, users };
  } finally {
    // In an aborted transaction this fails, and the rollback puts the setting back anyway.
    await client.query('set session_replication_role = origin').catch(() => {});
  }
}

/** The login accounts, with their ids and roles and no password. Null when the backup or the database has none to hold. */
async function restoreUsers(client, dir) {
  const file = path.join(dir, '_auth_users.jsonl');
  if (!existsSync(file)) return null;
  if (!(await client.query("select to_regclass('auth.users') t")).rows[0].t) return null;
  const have = new Set((await client.query(
    "select attname from pg_attribute where attrelid = 'auth.users'::regclass and attnum > 0 and not attisdropped")).rows.map((r) => r.attname));
  const from = { id: 'id', aud: 'aud', role: 'role', email: 'email', raw_app_meta_data: 'app_metadata',
    raw_user_meta_data: 'user_metadata', created_at: 'created_at', updated_at: 'updated_at' };
  const cols = Object.keys(from).filter((c) => have.has(c));
  let n = 0;
  for await (const b of batches(file)) {
    const rows = b.map((l) => { const u = JSON.parse(l); return Object.fromEntries(cols.map((c) => [c, u[from[c]] ?? null])); });
    const r = await client.query(`insert into auth.users (${cols.map(q).join(', ')})
      select ${cols.map(q).join(', ')} from jsonb_populate_recordset(null::auth.users, $1::jsonb) on conflict (id) do nothing`, [JSON.stringify(rows)]);
    n += r.rowCount;
  }
  return n;
}

const LOCAL = ['localhost', '127.0.0.1', '::1'];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [src, url] = process.argv.slice(2);
  const into = process.argv.includes('--into') ? process.argv[process.argv.indexOf('--into') + 1] : null;
  if (!src || !url) { console.error('usage: node restore.mjs <backup tarball or dir> <database url> [--into <host>]'); process.exit(2); }
  const host = new URL(url).hostname;
  if (!LOCAL.includes(host) && into !== host) {
    console.error(`${host} is not a local database. Restoring EMPTIES every table in the backup first; to do that there, add: --into ${host}`);
    process.exit(2);
  }
  const { default: pg } = await import('pg');
  let dir = src, made = null;
  if (statSync(src).isFile()) {
    made = dir = mkdtempSync(path.join(tmpdir(), 'supabase-restore-'));
    execFileSync('tar', ['xzf', src, '-C', dir]);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('begin');
    const r = await restoreInto(client, dir);
    await client.query('commit');
    console.log(`restored ${r.rows} rows into ${r.tables} tables`
      + (r.skipped.length ? `; skipped (not tables): ${r.skipped.join(', ')}` : '')
      + (r.users == null ? '; login accounts: none restored' : `; ${r.users} login accounts recreated without passwords`));
  } catch (e) {
    await client.query('rollback').catch(() => {});
    console.error(`restore failed, nothing was changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
    if (made) rmSync(made, { recursive: true, force: true });
  }
}
