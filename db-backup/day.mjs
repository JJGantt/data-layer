// Make today's dump if no machine has (README § Backups):  node day.mjs <dir> --as <mac|pi> [--fallback]
// Needs SUPABASE_URL and SUPABASE_KEY; backup.sh gives them. Exits 0 once today has a proven dump on some machine.
import { mkdir, readdir, rename, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { api, sleep } from './api.mjs';
import { dump } from './dump.mjs';
import { implausible, parseManifest, readArchive, verifyArchive } from './archive.mjs';
import { LEASE_MS, Lost, ledger } from './claim.mjs';
import { dumpsIn, prune } from './keep.mjs';

const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const ops = process.env.OPS || path.join(process.env.HOME, 'repos/health/responder/bin/ops');
async function report(message, context) {
  console.error(`${message}: ${context}`);
  await promisify(execFile)(ops, ['error', 'supabase-backup', message, context]).catch((e) => console.error(`and reporting that to the ops responder failed: ${e.message}`));
}
// The local day, so an evening run is not filed under tomorrow.
const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** The days strictly between two days. */
export function between(a, b) {
  const out = [], d = new Date(`${a}T12:00:00Z`);
  for (d.setUTCDate(d.getUTCDate() + 1); d.toISOString().slice(0, 10) < b; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

async function make({ dir, day, request, project, claim }) {
  const name = `supabase-${day}.tar.gz`, final = path.join(dir, name);
  const older = [...(await dumpsIn(dir)).entries()].filter(([f]) => f < name);
  // A finished dump whose claim was never marked done (the network went at that moment), or one made before claims.
  if ((await dumpsIn(dir)).has(name)) {
    const v = await verifyArchive(final).catch((e) => e);
    if (!(v instanceof Error)) {
      await claim.done({ file: name, bytes: v.bytes, sha256: v.sha256, tables: v.count, rows: v.total });
      console.log(`${name} is already here and complete`);
      return { v, made: false };
    }
    await report('a database backup on this machine is damaged; making it again', v.message);
    await rename(final, path.join(dir, `.damaged-${randomUUID().slice(0, 8)}-${name}`));
  }
  for (const f of await readdir(dir)) if (f.startsWith('.dump-')) await rm(path.join(dir, f), { recursive: true, force: true });
  // Room for the archive, the largest table beside it, and some over: a full disk hurts everything else on the machine.
  const fsys = await statfs(dir), free = fsys.bavail * fsys.bsize;
  const need = (older.at(-1)?.[1] || 0) * 3 + Number(process.env.BACKUP_SPARE_BYTES || 1e9);
  if (free < need) throw new Error(`not enough disk for a dump: ${mb(free)} free, ${mb(need)} wanted`);
  const work = path.join(dir, `.dump-${day}-${randomUUID().slice(0, 8)}`), tmp = path.join(work, name);
  await mkdir(work, { mode: 0o700 });
  try {
    await dump({ request, project, file: tmp, work, beat: claim.beat });
    const v = await verifyArchive(tmp);
    let odd = [];
    if (older.length) {
      const [prev] = older.at(-1);
      odd = await readArchive(path.join(dir, prev), { parse: false }).then((p) => implausible(parseManifest(p.manifest), v),
        (e) => [`the dump before it, ${prev}, cannot be read: ${e.message}`]);
    }
    try {
      await claim.done({ file: name, bytes: v.bytes, sha256: v.sha256, tables: v.count, rows: v.total, ...(odd.length ? { odd: odd.slice(0, 5) } : {}) });
    } catch (e) {
      // A good dump is kept when the database cannot be told about it; the next run finds it here.
      if (!(e instanceof Lost)) await rename(tmp, final);
      throw e;
    }
    await rename(tmp, final);
    console.log(`${v.count} tables, ${v.total} rows -> ${final} (${mb(v.bytes)})`);
    return { v, odd, made: true };
  } finally { await rm(work, { recursive: true, force: true }); }
}

export async function runDay({ dir, me, fallback, url, key, now = new Date() }) {
  const request = api({ url, key }), book = ledger(request), day = dayOf(now);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (;;) {
    const seen = await book.read(), s = seen.state;
    if (s && s.day > day) throw new Error(`the last dump is for ${s.day} and this machine thinks today is ${day}`);
    const today = s?.day === day ? s : null;
    if (today?.state === 'done') {
      const here = (await dumpsIn(dir)).get(today.dump.file);
      if (today.by !== me || here === today.dump.bytes) {
        console.log(`today's dump was made by ${today.by}: ${today.dump.tables} tables, ${today.dump.rows} rows, ${mb(today.dump.bytes)}`);
        return { made: false };
      }
      console.warn(`${today.dump.file} was made here and is gone or a different size; making it again`);
    }
    if (today?.state === 'running') {
      const left = LEASE_MS - (seen.now - Date.parse(today.beat));
      if (left > 0) {
        console.log(`${today.by} is making today's dump; looking again in ${Math.ceil(left / 1000)} s`);
        await sleep(left + 50);
        continue;
      }
    }
    const claim = await book.take(seen, { day, by: me });
    if (!claim) continue;
    const other = today && today.by !== me ? today : null;
    const had = (await dumpsIn(dir)).has(`supabase-${day}.tar.gz`);
    if ((fallback || other) && !had) {
      await report(`${me} is making today's database backup because the other machine did not`,
        !other ? 'it never started one' : other.state === 'failed' ? `${other.by} failed: ${other.error}` : `${other.by} started one and was last heard from at ${other.beat}`);
    }
    let r;
    try { r = await make({ dir, day, request, project: url, claim }); } catch (e) {
      if (e instanceof Lost) { console.warn(`${e.message}; leaving it to that machine`); continue; }
      await claim.failed(e.message).catch((f) => console.error(`and saying so failed: ${f.message}`));
      throw e;
    }
    const gap = claim.last ? between(claim.last.day, day) : [];
    if (gap.length) await report('no machine made a database backup on some days', gap.join(', '));
    if (r.odd?.length) await report("today's database backup has implausible row counts; older ones are all kept", r.odd.join('; '));
    else if (r.made) await prune(dir);
    return { made: r.made };
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const args = process.argv.slice(2), as = args.indexOf('--as'), me = as >= 0 ? args.splice(as, 2)[1] : null;
  const fallback = args.includes('--fallback'), dir = args.find((a) => !a.startsWith('--'));
  const { SUPABASE_URL: url, SUPABASE_KEY: key } = process.env;
  if (!dir || !me) { console.error('usage: day.mjs <dir> --as <machine> [--fallback]'); process.exit(2); }
  if (!url || !key) { console.error('need SUPABASE_URL and SUPABASE_KEY'); process.exit(2); }
  const t = Date.now();
  await runDay({ dir, me, fallback, url, key });
  console.log(`took ${Math.round((Date.now() - t) / 1000)} s, at most ${Math.round(process.resourceUsage().maxRSS / 1024)} MB of memory`);
}
