// Copy whole Supabase Storage buckets into a folder on this machine, each run fetching only what changed
// (README § The frame pictures' backup). It signs in as a service login that can only read those buckets.
//
//   node storage-backup/backup.mjs <folder> <login env file> <bucket>...
//
// A failure on one file does not stop the others: everything that can be copied is, and the exit is 1 with the
// failures at the end of the output, where ops-job picks them up.
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { append, blobPath, dropTornLine, keyOf, readHistory, stateAt } from './history.mjs';

const [DIR, ENV, ...BUCKETS] = process.argv.slice(2);
if (!BUCKETS.length) { console.error('usage: backup.mjs <folder> <login env file> <bucket>...'); process.exit(2); }
const env = Object.fromEntries(readFileSync(ENV, 'utf8').split('\n').filter((l) => l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const URL_ = env.SUPABASE_URL;
const WAITS = (process.env.STORAGE_BACKUP_WAITS || '2000,5000,15000,30000,60000,60000').split(',').map(Number);
const SPARE = Number(process.env.STORAGE_BACKUP_SPARE || 10e9);      // disk left alone after a run
const AT_ONCE = 8;
const REREAD_DAYS = 30;      // every stored file's bytes are read back and checked once in this many days
const at = new Date().toISOString();
const failures = [];
const fail = (msg) => { failures.push(msg); console.log(`FAILED ${msg}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `read` consumes the body inside the retry, so a connection dropped halfway through a file is retried too.
async function request(url, opts, read) {
  for (let i = 0; ; i++) {
    let why;
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(300_000) });
      if (res.status < 500 && res.status !== 429) return await read(res);
      why = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
    } catch (e) {
      if (e.fatal) throw e;
      why = `${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`;
    }
    if (i >= WAITS.length) throw new Error(why);
    await sleep(WAITS[i]);
  }
}
const fatal = (msg) => Object.assign(new Error(msg), { fatal: true });
const json = async (res) => {
  const text = await res.text();
  if (!res.ok) throw fatal(`HTTP ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
};

// A token lasts an hour and the first run is longer. One sign-in at a time, shared by whoever is waiting.
let session = null;
function auth() {
  if (!session || Date.now() > session.until) {
    const until = Date.now() + 40 * 60_000;
    session = { until, headers: request(`${URL_}/auth/v1/token?grant_type=password`, {
      method: 'POST', headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: env.SUPABASE_SVC_EMAIL, password: env.SUPABASE_SVC_PASSWORD }),
    }, json).then((s) => ({ apikey: env.SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${s.access_token}` })) };
  }
  return session.headers;
}

async function list(bucket) {
  const objects = [];
  for (let cursor; ;) {
    const page = await request(`${URL_}/storage/v1/object/list-v2/${bucket}`, {
      method: 'POST', headers: { ...await auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: '', limit: 1000, with_delimiter: false, ...(cursor && { cursor }) }),
    }, json);
    if (!Array.isArray(page.objects)) throw new Error(`${bucket}: the answer has no list of files`);
    objects.push(...page.objects);
    if (!page.hasNext) break;
    if (!page.nextCursor || page.nextCursor === cursor) throw new Error(`${bucket}: the listing stopped partway`);
    cursor = page.nextCursor;
  }
  // A login that lost its access is answered with an empty list, not a refusal.
  if (!objects.length) throw new Error(`${bucket}: Supabase lists no files at all`);
  return objects.map((o) => ({ bucket, name: o.name, version: o.version, size: Number(o.metadata?.size),
    etag: o.metadata?.eTag, type: o.metadata?.mimetype, cache: o.metadata?.cacheControl }));
}

const urlName = (name) => name.split('/').map(encodeURIComponent).join('/');
const isMissing = (status, text) => status === 404 || (status === 400 && /"statusCode":"404"/.test(text));

// The file as it is now, or null when it is no longer there.
async function current(o) {
  return request(`${URL_}/storage/v1/object/info/authenticated/${o.bucket}/${urlName(o.name)}`, { headers: await auth() },
    async (res) => {
      if (res.ok) {
        const i = await res.json();
        return { bucket: o.bucket, name: o.name, version: i.version, size: Number(i.size), etag: i.etag, type: i.content_type, cache: i.cache_control };
      }
      const text = await res.text();
      if (isMissing(res.status, text)) return null;
      throw fatal(`HTTP ${res.status} ${text.slice(0, 200)}`);
    });
}

// Download one file into files/, checked against the size and MD5 Supabase holds for it. Returns its sha256, null when
// the file is gone, or undefined when what came is not what the listing described.
let tmpN = 0;
async function download(o) {
  const tmp = path.join(DIR, 'tmp', String(++tmpN));
  try {
    // The version in the address keeps a cache on the way from answering with an older one.
    return await request(`${URL_}/storage/v1/object/authenticated/${o.bucket}/${urlName(o.name)}?v=${o.version}`,
      { headers: await auth() }, async (res) => {
        if (!res.ok) {
          const text = await res.text();
          if (isMissing(res.status, text)) return null;
          throw fatal(`HTTP ${res.status} ${text.slice(0, 200)}`);
        }
        const sha = createHash('sha256'), md5 = createHash('md5');
        let size = 0;
        const out = await open(tmp, 'w', 0o600);
        try {
          for await (const chunk of res.body) { sha.update(chunk); md5.update(chunk); size += chunk.length; await out.writeFile(chunk); }
          await out.sync();
        } finally { await out.close(); }
        const etag = (o.etag || '').replace(/"/g, '');
        // The ETag of a file uploaded in parts ("…-3") is not its MD5.
        if (size !== o.size || (/^[0-9a-f]{32}$/.test(etag) && md5.digest('hex') !== etag)) return undefined;
        const sum = sha.digest('hex'), to = blobPath(DIR, sum);
        await mkdir(path.dirname(to), { recursive: true });
        await rename(tmp, to);
        return sum;
      });
  } finally { await rm(tmp, { force: true }); }
}

let copied = 0, bytes = 0, vanished = 0;
async function copy(listed) {
  let o = listed;
  for (let tries = 0; tries < 3; tries++) {
    const sha256 = await download(o);
    if (sha256) {
      append(DIR, [{ at, op: 'put', bucket: o.bucket, name: o.name, version: o.version, sha256, size: o.size, type: o.type, cache: o.cache }]);
      copied++; bytes += o.size;
      return;
    }
    const now = await current(o);              // replaced or deleted since the listing
    if (!now) { vanished++; return; }
    o = now;
  }
  throw new Error('what downloads does not match the size and MD5 Supabase holds');
}

async function inParallel(items, fn) {
  const queue = items.values();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (const item of queue) await fn(item); }));
}

async function lock() {
  const file = path.join(DIR, 'lock');
  const held = await readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (held) {
    let alive = true;
    try { process.kill(Number(held), 0); } catch (e) { alive = e.code === 'EPERM'; }
    if (alive) { console.error(`another run (pid ${held}) is still going`); process.exit(75); }
    await rm(file);
  }
  await writeFile(file, String(process.pid), { flag: 'wx' });
  return () => rm(file, { force: true });
}

async function sha256Of(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

// Every file the history names must be here at its size, and a share of them each day must still read back as
// themselves. A damaged one is set aside, so it is fetched again if Supabase still has it.
async function checkStored(events) {
  const sizes = new Map(events.filter((e) => e.op === 'put').map((e) => [e.sha256, e]));
  const day = Math.floor(Date.now() / 86_400_000) % REREAD_DAYS;
  const all = process.env.STORAGE_BACKUP_REREAD_ALL === '1';
  const bad = new Set();
  let reread = 0;
  await inParallel([...sizes], async ([sha, e]) => {
    const file = blobPath(DIR, sha);
    const st = await stat(file).catch((err) => { if (err.code === 'ENOENT') return null; throw err; });
    let ok = st?.size === e.size;
    if (ok && (all || parseInt(sha.slice(0, 8), 16) % REREAD_DAYS === day)) { reread++; ok = await sha256Of(file) === sha; }
    if (ok) return;
    bad.add(sha);
    if (st) await rename(file, `${file}.damaged`);
    fail(`the stored copy of ${keyOf(e)} was ${st ? 'damaged' : 'missing'}; it is fetched again if Supabase still has it`);
  });
  return { bad, stored: sizes.size, reread };
}

await mkdir(path.join(DIR, 'files'), { recursive: true, mode: 0o700 });
const unlock = await lock();
try {
  await rm(path.join(DIR, 'tmp'), { recursive: true, force: true });
  await mkdir(path.join(DIR, 'tmp'));
  dropTornLine(DIR);
  const events = readHistory(DIR);
  const { bad, reread } = await checkStored(events);
  const had = stateAt(events);

  for (const bucket of BUCKETS) {
    let objects;
    try { objects = await list(bucket); } catch (e) { fail(`listing ${bucket}: ${e.message}`); continue; }
    const need = objects.filter((o) => {
      const h = had.get(keyOf(o));
      return !h || h.version !== o.version || bad.has(h.sha256);
    });
    const size = need.reduce((n, o) => n + (o.size || 0), 0);
    const disk = await statfs(DIR);
    if (need.length && disk.bavail * disk.bsize < size + SPARE) {
      fail(`${bucket}: ${need.length} files (${Math.round(size / 1e6)} MB) do not fit; ${Math.round(disk.bavail * disk.bsize / 1e6)} MB free`);
      continue;
    }
    await inParallel(need, (o) => copy(o).catch((e) => fail(`${keyOf(o)}: ${e.message}`)));

    const listed = new Set(objects.map(keyOf));
    const mine = [...had.values()].filter((h) => h.bucket === bucket);
    const gone = mine.filter((h) => !listed.has(keyOf(h)));
    append(DIR, gone.map((h) => ({ at, op: 'gone', bucket, name: h.name })));
    console.log(`${bucket}: ${objects.length} files in Supabase, ${need.length} new or changed, ${gone.length} deleted there since the last run (kept here)`);
    // Recorded either way and nothing is lost here; it is the live bucket somebody should look at.
    if (gone.length > mine.length / 5) fail(`${bucket}: ${gone.length} of its ${mine.length} files were deleted from Supabase since the last run; the copies are kept`);
  }
  const versions = new Set(readHistory(DIR).filter((e) => e.op === 'put').map((e) => e.sha256)).size;
  console.log(`${at}: copied ${copied} files (${(bytes / 1e6).toFixed(1)} MB), ${vanished} gone before they could be copied, `
    + `${reread} stored files read back, ${versions} kept in all`);
} finally {
  await unlock();
}
if (failures.length) {
  console.error(`${failures.length} failed:\n${failures.slice(0, 20).map((f) => `  ${f}`).join('\n')}`);
  process.exit(1);
}
