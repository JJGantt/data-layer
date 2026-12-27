// Dump every table in the Supabase project to newline-delimited JSON, one file per table, into a
// dated tarball on this machine.
//
// Why this and not pg_dump: neither machine has pg_dump, and `supabase db dump` goes through the
// pooler and hangs here. PostgREST needs nothing but the service key that is already on disk.
//
// What this does NOT capture is schema — no DDL, no policies, no functions. That is deliberate:
// the schema is supabase/migrations/, which is in git and therefore already backed up better than
// a tarball could. A restore is the migrations followed by restore.mjs, which loads these rows.
// The login accounts are dumped beside the tables (_auth_users.jsonl, without their passwords, which the
// API does not give out). NOT covered: Storage (the frame pictures
// have their own backup, storage-backup/; no other bucket has one), the vault secret, edge-function
// secrets, and anything else that exists only in the dashboard.
//
// Usage: SUPABASE_URL=... SUPABASE_KEY=... node backup.mjs <outdir>

import { mkdir, writeFile, rm, readdir, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
const exec = promisify(execFile);

const URL_ = process.env.SUPABASE_URL;
const KEY  = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
const OUT  = process.argv[2] || path.join(process.env.HOME, 'supabase-backups');
if (!URL_ || !KEY) { console.error('need SUPABASE_URL and SUPABASE_KEY'); process.exit(1); }
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };

// It runs before dawn on a Mac that is usually asleep, so it often starts in a dark wake before the network
// is steady, or (when the Mac slept through its slot) the moment it wakes, before DNS answers. A dropped
// connection or a 5xx is retried with backoff for about four minutes rather than failing the night; under
// a minute was not enough for a cold wake.
async function fetchRetry(url, opts) {
  const waits = [2000, 5000, 15000, 30000, 60000, 60000, 60000];
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, opts);
      if (res.status < 500 || i >= waits.length) return res;
      console.warn(`  ${url}: HTTP ${res.status} (will retry)`);
    } catch (e) {
      if (i >= waits.length) throw e;
      console.warn(`  ${url}: ${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''} (will retry)`);
    }
    await new Promise(r => setTimeout(r, waits[i]));
  }
}

// The local day, so an evening run is not filed under tomorrow and overwritten by the 04:15 one.
const d = new Date();
const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const work  = path.join(OUT, `.work-${stamp}`);
await mkdir(OUT, { recursive: true });
// A run that failed left its work directory and half-made tarball behind.
for (const f of await readdir(OUT)) if (/^\.(work|tmp)-/.test(f)) await rm(path.join(OUT, f), { recursive: true, force: true });
await mkdir(work, { recursive: true });

// The OpenAPI root lists exactly what the service key can read.
const spec = await (await fetchRetry(`${URL_}/rest/v1/`, { headers: H })).json();
const tables = Object.keys(spec.paths || {})
  .filter(p => p !== '/' && !p.includes('{') && !p.startsWith('/rpc/'))
  .map(p => p.slice(1)).sort();

// Each table is paged by its primary key: the next page is the rows after the last key seen, which the
// database answers from the index. Paging by offset instead makes page N re-read the N*1000 rows before
// it, so a table of millions costs billions of row reads and drains the database's disk I/O budget.
// A table with no primary key is small and paged by offset, ordered by every column so the pages are stable.
// A table ends at an EMPTY page, never at a short one: with the server's row cap set under the page size
// every page is short, and stopping there would cut each table to one page and still exit 0.
const pkOf = (t) => Object.entries(spec.definitions?.[t]?.properties || {})
  .filter(([, p]) => (p.description || '').includes('<pk/>')).map(([c]) => c);
const lit = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// Rows strictly after `last` in (c1, c2, ...) order, as a PostgREST `or` filter.
const after = (pk, last) => 'or=' + encodeURIComponent(`(${pk.map((c, i) => {
  const eqs = pk.slice(0, i).map((p) => `${p}.eq.${lit(last[p])}`);
  const gt = `${c}.gt.${lit(last[c])}`;
  return eqs.length ? `and(${[...eqs, gt].join(',')})` : gt;
}).join(',')})`);

let totalRows = 0; const summary = [];
for (const t of tables) {
  const lines = [];
  const pk = pkOf(t);
  let last = null;
  const cols = Object.keys(spec.definitions?.[t]?.properties || {});
  for (let from = 0; ; ) {
    const q = pk.length
      ? `${URL_}/rest/v1/${t}?select=*&order=${pk.map((c) => `${c}.asc`).join(',')}&limit=1000`
        + (last ? `&${after(pk, last)}` : '')
      : `${URL_}/rest/v1/${t}?select=*&limit=1000&offset=${from}` + (cols.length ? `&order=${cols.map((c) => `${c}.asc`).join(',')}` : '');
    const res = await fetchRetry(q, { headers: H });
    // A table cut short would look complete in the archive, so any failure fails the whole backup.
    if (!res.ok) throw new Error(`${t}: HTTP ${res.status} ${await res.text()}`);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error(`${t}: the answer is not a list of rows: ${JSON.stringify(batch).slice(0, 200)}`);
    if (!batch.length) break;
    for (const r of batch) lines.push(JSON.stringify(r));
    from += batch.length;
    last = batch[batch.length - 1];
  }
  await writeFile(path.join(work, `${t}.jsonl`), lines.join('\n') + (lines.length ? '\n' : ''));
  totalRows += lines.length; summary.push(`${t}\t${lines.length}`);
}
// The login accounts: three tables reference them by id, so a restore recreates them first.
const users = [];
for (let page = 1; ; page++) {
  const res = await fetchRetry(`${URL_}/auth/v1/admin/users?page=${page}&per_page=1000`, { headers: H });
  if (!res.ok) throw new Error(`auth users: HTTP ${res.status} ${await res.text()}`);
  const batch = (await res.json()).users;
  if (!Array.isArray(batch)) throw new Error('auth users: the answer has no list of users');
  if (!batch.length) break;
  users.push(...batch);
}
await writeFile(path.join(work, '_auth_users.jsonl'), users.map((u) => JSON.stringify(u)).join('\n') + (users.length ? '\n' : ''));

await writeFile(path.join(work, '_manifest.txt'),
  `supabase backup ${new Date().toISOString()}\nproject ${URL_}\n${tables.length} tables, ${totalRows} rows, ${users.length} login accounts\n\n`
  + summary.join('\n') + '\n');

const tmp = path.join(OUT, `.tmp-${stamp}.tar.gz`);
const final = path.join(OUT, `supabase-${stamp}.tar.gz`);
await exec('tar', ['czf', tmp, '-C', work, '.']);
// Prove the archive before it replaces anything — a truncated tarball that is never opened until
// it is needed is worse than no backup, because it stops anyone looking for one.
await exec('tar', ['tzf', tmp]);
await exec('mv', [tmp, final]);
await rm(work, { recursive: true, force: true });
const sz = (await stat(final)).size;
console.log(`${tables.length} tables, ${totalRows} rows -> ${final} (${(sz/1048576).toFixed(1)} MB)`);

// Retention: every 1st-of-month kept forever, plus the last 14 of anything else.
const keep = 14;
const all = (await readdir(OUT)).filter(f => /^supabase-\d{4}-\d\d-\d\d\.tar\.gz$/.test(f)).sort();
const monthly = new Set(all.filter(f => f.endsWith('-01.tar.gz')));
const rest = all.filter(f => !monthly.has(f));
for (const f of rest.slice(0, Math.max(0, rest.length - keep))) {
  await rm(path.join(OUT, f)); console.log(`  pruned ${f}`);
}
console.log(`retained: ${monthly.size} monthly + ${Math.min(rest.length, keep)} recent`);
