// Copy Supabase Storage buckets somewhere else, each run fetching only what changed (README § The uploaded files' backups).
//
//   node storage-backup/backup.mjs <folder> <login env file> <bucket>...     into a folder here, signed in as a service login
//   node storage-backup/backup.mjs cloud                                     every bucket, encrypted, into the cloud bucket,
//                                                                            with the Supabase key and cloud.mjs's settings
//                                                                            from the environment
//
// A failure on one file does not stop the others: everything that can be copied is, and the exit is 1 with the
// failures at the end of the output, where ops-job picks them up.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { cloudStore } from './cloud.mjs';
import { folderStore } from './folder.mjs';
import { keyOf, stateAt } from './history.mjs';
import { fatal, inParallel, request } from './net.mjs';

const [WHERE, ENV, ...NAMED] = process.argv.slice(2);
const CLOUD = WHERE === 'cloud';
if (!CLOUD && !NAMED.length) { console.error('usage: backup.mjs <folder> <login env file> <bucket>... | backup.mjs cloud'); process.exit(2); }
const env = CLOUD ? process.env : Object.fromEntries(readFileSync(ENV, 'utf8').split('\n').filter((l) => l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const URL_ = env.SUPABASE_URL;
if (!URL_ || (CLOUD && !env.SUPABASE_KEY)) { console.error('need SUPABASE_URL and SUPABASE_KEY'); process.exit(2); }
const store = CLOUD ? cloudStore() : folderStore(WHERE);
const REREAD_DAYS = 30;      // every stored file's bytes are read back and checked once in this many days
// Emptied on purpose within days (pi-desk's sweep of voice audio; the rented Mac's handed-over commits; the hub's image
// edits, deleted a day old), so files disappearing from these is not a sign of anything.
const SWEPT = new Set(['voice-clips', 'voice-attachments', 'rented-desk', 'image-edits']);
const at = new Date().toISOString();
const failures = [];
const fail = (msg) => { failures.push(msg); console.log(`FAILED ${msg}`); };

const json = async (res) => {
  const text = await res.text();
  if (!res.ok) throw fatal(`HTTP ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
};

// A token lasts an hour and the first run is longer. One sign-in at a time, shared by whoever is waiting.
let session = null;
function auth() {
  if (CLOUD) return { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}` };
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

// Download one file to `tmp`, checked against the size and MD5 Supabase holds for it. Returns its sha256, null when
// the file is gone, or undefined when what came is not what the listing described.
async function download(o, tmp) {
  // The version in the address keeps a cache on the way from answering with an older one.
  return request(`${URL_}/storage/v1/object/authenticated/${o.bucket}/${urlName(o.name)}?v=${o.version}`,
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
      return sha.digest('hex');
    });
}

let tmpN = 0, copied = 0, bytes = 0, vanished = 0;
async function copy(listed) {
  const tmp = path.join(store.tmp, String(++tmpN));
  try {
    let o = listed;
    for (let tries = 0; tries < 3; tries++) {
      const sha256 = await download(o, tmp);
      if (sha256) {
        await store.keep(sha256, tmp);
        await store.append([{ at, op: 'put', bucket: o.bucket, name: o.name, version: o.version, sha256, size: o.size, type: o.type, cache: o.cache }]);
        copied++; bytes += o.size;
        return;
      }
      const now = await current(o);              // replaced or deleted since the listing
      if (!now) { vanished++; return; }
      o = now;
    }
    throw new Error('what downloads does not match the size and MD5 Supabase holds');
  } finally { await rm(tmp, { force: true }); }
}

// Every file the history names must be there at its size, and a share of them each day must still read back as
// themselves. A damaged one is fetched again if Supabase still has it.
async function checkStored(events) {
  const kept = new Map(events.filter((e) => e.op === 'put').map((e) => [e.sha256, e]));
  const day = Math.floor(Date.now() / 86_400_000) % REREAD_DAYS;
  const all = process.env.STORAGE_BACKUP_REREAD_ALL === '1';
  const bad = new Set();
  let reread = 0;
  await inParallel([...kept], store.atOnce, async ([sha, e]) => {
    const whole = all || parseInt(sha.slice(0, 8), 16) % REREAD_DAYS === day;
    if (whole) reread++;
    const wrong = await store.check(sha, e.size, whole);
    if (!wrong) return;
    bad.add(sha);
    fail(`the stored copy of ${keyOf(e)} was ${wrong}; it is fetched again if Supabase still has it`);
  });
  return { bad, reread };
}

await store.open();
try {
  await rm(store.tmp, { recursive: true, force: true });
  await mkdir(store.tmp, { recursive: true });
  const events = await store.history();
  const { bad, reread } = await checkStored(events);
  const had = stateAt(events);
  const hadIn = (bucket) => [...had.values()].filter((h) => h.bucket === bucket);
  let buckets = NAMED;
  if (CLOUD) {
    const found = await request(`${URL_}/storage/v1/bucket`, { headers: auth() }, json);
    buckets = found.map((b) => b.id).sort();
    for (const b of new Set([...had.values()].map((h) => h.bucket))) {
      if (buckets.includes(b)) continue;
      fail(`${b}: the bucket itself is no longer in Supabase; its files are kept`);
      await store.append(hadIn(b).map((h) => ({ at, op: 'gone', bucket: b, name: h.name })));      // so it is said once
    }
  }

  for (const bucket of buckets) {
    const mine = hadIn(bucket);
    let objects;
    try {
      objects = await list(bucket);
      // A login that lost its access is answered with an empty list, not a refusal.
      if (!objects.length && !SWEPT.has(bucket) && (NAMED.includes(bucket) || mine.length)) throw new Error('Supabase lists no files at all');
    } catch (e) { fail(`listing ${bucket}: ${e.message}`); continue; }
    const need = objects.filter((o) => {
      const h = had.get(keyOf(o));
      return !h || h.version !== o.version || bad.has(h.sha256);
    });
    const size = need.reduce((n, o) => n + (o.size || 0), 0);
    const full = need.length ? await store.noRoomFor(size) : null;
    if (full) { fail(`${bucket}: ${need.length} files (${Math.round(size / 1e6)} MB) do not fit; ${full}`); continue; }
    await inParallel(need, store.atOnce, (o) => copy(o).catch((e) => fail(`${keyOf(o)}: ${e.message}`)));

    const listed = new Set(objects.map(keyOf));
    const gone = mine.filter((h) => !listed.has(keyOf(h)));
    await store.append(gone.map((h) => ({ at, op: 'gone', bucket, name: h.name })));
    await store.flush();
    console.log(`${bucket}: ${objects.length} files in Supabase, ${need.length} new or changed, ${gone.length} deleted there since the last run (kept here)`);
    // Recorded either way and nothing is lost here; it is the live bucket somebody should look at.
    if (gone.length > Math.max(5, mine.length / 5) && !SWEPT.has(bucket)) fail(`${bucket}: ${gone.length} of its ${mine.length} files were deleted from Supabase since the last run; the copies are kept`);
  }
  const versions = new Set((await store.history()).filter((e) => e.op === 'put').map((e) => e.sha256)).size;
  const summary = `${at}: copied ${copied} files (${(bytes / 1e6).toFixed(1)} MB), ${vanished} gone before they could be copied, `
    + `${reread} stored files read back, ${versions} kept in all`;
  console.log(summary);
  if (!failures.length) await store.finish(summary);
} finally {
  await store.close();
}
if (failures.length) {
  console.error(`${failures.length} failed:\n${failures.slice(0, 20).map((f) => `  ${f}`).join('\n')}`);
  process.exit(1);
}
