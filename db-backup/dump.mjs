// Dump every table to an archive (archive.mjs), a page at a time, holding one page in memory and one table on disk.
//
// Why PostgREST and not pg_dump: neither machine has pg_dump, and `supabase db dump` goes through the pooler and hangs
// here. This needs nothing but the service key that is already on disk.
//
// Not captured: the schema (supabase/migrations/ is it; a restore is the migrations, then restore.mjs), login accounts'
// passwords (the API does not give them out), Storage (storage-backup/ copies it), the vault secret, edge-function secrets
// and anything else that exists only in the dashboard.
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeArchive } from './archive.mjs';
import { sleep } from './api.mjs';

// The database is small and other things are using it. PostgREST builds a page's JSON in the database's memory, so pages
// are sized by weight, not only by rows; and after each page it is left alone for as long as the page took.
const PAGE_BYTES = 1_000_000, MAX_ROWS = 1000, FIRST_ROWS = 20, MAX_PAUSE_MS = 2000;

const lit = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// Rows strictly after `last` in (c1, c2, ...) order, as a PostgREST `or` filter.
const after = (pk, last) => 'or=' + encodeURIComponent(`(${pk.map((c, i) => {
  const eqs = pk.slice(0, i).map((p) => `${p}.eq.${lit(last[p])}`), gt = `${c}.gt.${lit(last[c])}`;
  return eqs.length ? `and(${[...eqs, gt].join(',')})` : gt;
}).join(',')})`);

/** The rows of one table, a page at a time. Paged by primary key: the next page is the rows after the last key seen,
 *  which the database answers from the index, where an offset re-reads everything before it. A table with no primary key is
 *  small and paged by offset, ordered by every column so the pages are stable. A table ends at an EMPTY page, never at a
 *  short one: with the server's row cap under the page size every page is short. */
async function* pages(request, table, columns) {
  const cols = Object.keys(columns), pk = cols.filter((c) => (columns[c].description || '').includes('<pk/>'));
  let limit = FIRST_ROWS, last = null, offset = 0;
  for (;;) {
    const rows = (attempt) => Math.max(1, limit >> attempt);   // a page the database could not finish is asked for smaller
    const order = (pk.length ? pk : cols).map((c) => `${c}.asc`).join(',');
    const at = Date.now();
    const res = await request((n) => `/rest/v1/${table}?select=*&limit=${rows(n)}${order ? `&order=${order}` : ''}`
      + (pk.length ? (last ? `&${after(pk, last)}` : '') : `&offset=${offset}`));
    // A table cut short would look complete in the archive, so any failure fails the whole backup.
    if (!res.ok) throw new Error(`${table}: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    if (!Array.isArray(res.body)) throw new Error(`${table}: the answer is not a list of rows: ${res.text.slice(0, 200)}`);
    if (!res.body.length) return;
    yield res.body;
    offset += res.body.length; last = res.body.at(-1);
    limit = Math.max(1, Math.min(MAX_ROWS, limit * 4, Math.floor(PAGE_BYTES / (res.bytes / res.body.length))));
    await sleep(Math.min(Date.now() - at, MAX_PAUSE_MS));
  }
}

/** Write the whole database to `file`, using `work` (a directory) for the table in hand. `beat` is awaited after every page. */
export async function dump({ request, project, file, work, beat = async () => {} }) {
  const root = await request('/rest/v1/');
  if (!root.ok) throw new Error(`the list of tables: HTTP ${root.status} ${root.text.slice(0, 300)}`);
  // The OpenAPI root lists exactly what the service key can read.
  const tables = Object.keys(root.body?.paths || {}).filter((p) => p !== '/' && !p.includes('{') && !p.startsWith('/rpc/')).map((p) => p.slice(1)).sort();
  if (!tables.length) throw new Error('the database lists no tables');
  const counts = [];
  async function* users() {
    for (let page = 1; ; page++) {
      const res = await request(`/auth/v1/admin/users?page=${page}&per_page=1000`);
      if (!res.ok) throw new Error(`auth users: HTTP ${res.status} ${res.text.slice(0, 300)}`);
      if (!Array.isArray(res.body?.users)) throw new Error('auth users: the answer has no list of users');
      if (!res.body.users.length) return;
      yield res.body.users;
    }
  }
  async function toFile(name, batches) {
    const p = path.join(work, name), f = await open(p, 'w', 0o600);
    let rows = 0, size = 0;
    try {
      for await (const batch of batches) {
        const buf = Buffer.from(batch.map((r) => JSON.stringify(r)).join('\n') + '\n');
        await f.writeFile(buf); rows += batch.length; size += buf.length;
        await beat();
      }
    } finally { await f.close(); }
    return { rows, entry: { name: `./${name}`, path: p, size } };
  }
  await writeArchive(file, (async function* () {
    for (const t of tables) {
      const { rows, entry } = await toFile(`${t}.jsonl`, pages(request, t, root.body.definitions?.[t]?.properties || {}));
      counts.push([t, rows]);
      yield entry;
      await rm(entry.path);
    }
    // The login accounts: three tables reference them by id, so a restore recreates them first.
    const accounts = await toFile('_auth_users.jsonl', users());
    yield accounts.entry;
    yield { name: './_manifest.txt', text: `supabase backup ${new Date().toISOString()}\nproject ${project}\n`
      + `${tables.length} tables, ${counts.reduce((a, [, n]) => a + n, 0)} rows, ${accounts.rows} login accounts\n\n`
      + counts.map(([t, n]) => `${t}\t${n}`).join('\n') + '\n' };
  })());
}
