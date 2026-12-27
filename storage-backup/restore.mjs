// Read files back out of the copy backup.mjs keeps. It runs where the copy is; bin/restore-storage drives it from a
// machine that holds the Supabase key.
//
//   node restore.mjs list <folder> [--at <time>] [--bucket <b>] [--prefix <p>]      one JSON line per file, as of then
//   node restore.mjs extract <folder> <to> [the same options]                       write them out as <to>/<bucket>/<name>
//   node restore.mjs put <folder>       upload each {url, sha256, type, cache} line on stdin to its signed address
//
// <folder> is `cloud` for the encrypted copy, with cloud.mjs's settings in the environment.
// Every file is checked against its SHA-256 before it is handed out.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { cloudStore } from './cloud.mjs';
import { folderStore } from './folder.mjs';
import { keyOf, stateAt } from './history.mjs';

const { values: opt, positionals: [cmd, dir, to] } = parseArgs({ allowPositionals: true,
  options: { at: { type: 'string' }, bucket: { type: 'string' }, prefix: { type: 'string', default: '' } } });

const store = dir && (dir === 'cloud' ? cloudStore() : folderStore(dir));
const chosen = async () => [...stateAt(await store.history(), opt.at ?? null).values()]
  .filter((e) => (!opt.bucket || e.bucket === opt.bucket) && e.name.startsWith(opt.prefix));

async function bytesOf(sha256) {
  const buf = await store.read(sha256);
  if (createHash('sha256').update(buf).digest('hex') !== sha256) throw new Error(`the stored copy ${sha256} is damaged`);
  return buf;
}

let failed = 0;
const each = async (label, fn) => { try { await fn(); } catch (e) { failed++; console.error(`${label}: ${e.message}`); } };

if (cmd === 'list' && dir) {
  for (const e of await chosen()) console.log(JSON.stringify(e));
} else if (cmd === 'extract' && to) {
  const files = await chosen(), root = path.resolve(to);
  for (const e of files) await each(keyOf(e), async () => {
    const out = path.resolve(root, e.bucket, e.name);
    if (!out.startsWith(root + path.sep)) throw new Error('its name leads outside the folder');
    const buf = await bytesOf(e.sha256);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, buf, { flag: 'wx' });
  });
  console.log(`${files.length - failed} of ${files.length} files written to ${root}`);
} else if (cmd === 'put' && dir) {
  let sent = 0;
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let next; !(next = await lines.next()).done;) {
      const f = JSON.parse(next.value);
      await each(f.name, async () => {
        const res = await fetch(f.url, { method: 'PUT', body: await bytesOf(f.sha256), signal: AbortSignal.timeout(300_000),
          headers: { 'Content-Type': f.type || 'application/octet-stream', ...(f.cache && { 'Cache-Control': f.cache }), 'x-upsert': 'true' } });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        sent++;
      });
    }
  }));
  console.log(`${sent} uploaded, ${failed} failed`);
} else {
  console.error('usage: restore.mjs list|extract|put <folder> … (see the top of this file)');
  process.exit(2);
}
process.exitCode = failed ? 1 : 0;
