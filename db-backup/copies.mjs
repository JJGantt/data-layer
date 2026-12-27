// Make this machine and another hold the same dumps (README § Backups):  node copies.mjs <dir> <host> <dir there>
// Each gets the ones only the other has, out of those the retention rule keeps, then each drops what it does not keep.
// Nothing else in either folder is touched. Exit 75: the other machine could not be reached.
// BACKUP_SSH replaces `ssh` (the tests' stand-in for another machine).
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { verifyArchive } from './archive.mjs';
import { dumpsIn, expired, isDump, prune } from './keep.mjs';

const run = promisify(execFile);
const SSH = process.env.BACKUP_SSH || 'ssh', OPTS = ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15'];
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export async function sync(dir, host, there, { mayPrune = true, log = console.log } = {}) {
  const ssh = (cmd) => run(SSH, [...OPTS, host, cmd], { timeout: 120_000 }).catch((e) => {
    throw Object.assign(new Error(`${host}: ${(e.stderr || e.message).trim()}`), { unreachable: e.code === 255 || e.killed });
  });
  const copy = (from, to) => run('rsync', ['-t', '-e', [SSH, ...OPTS].join(' '), from, to], { timeout: 45 * 60_000 }).catch((e) => {
    throw Object.assign(new Error(`copying ${path.basename(from)}: ${(e.stderr || e.message).trim()}`), { unreachable: /connection|broken pipe|timed? ?out/i.test(e.stderr || '') });
  });
  const listThere = async () => new Map((await ssh(`mkdir -p ${q(there)} && cd ${q(there)} && for f in supabase-*.tar.gz; do if [ -f "$f" ]; then echo "$f $(wc -c < "$f")"; fi; done`))
    .stdout.split('\n').map((l) => l.trim().split(/\s+/)).filter(([f]) => isDump(f || '')).map(([f, n]) => [f, Number(n)]));

  const here = await dumpsIn(dir), far = await listThere();
  const differ = [...here].filter(([f, n]) => far.has(f) && far.get(f) !== n).map(([f, n]) => `${f} is ${n} bytes here and ${far.get(f)} on ${host}`);
  if (differ.length) throw new Error(differ.join('; '));
  const gone = new Set(mayPrune ? expired([...here.keys(), ...far.keys()]) : []);
  const wanted = [...new Set([...here.keys(), ...far.keys()])].filter((f) => !gone.has(f)).sort();
  for (const f of wanted) {
    if (!here.has(f)) {
      const part = path.join(dir, `.pull-${f}`);
      try {
        await copy(`${host}:${there}/${f}`, part);
        await verifyArchive(part);   // a damaged copy is never put beside the good ones
        await rename(part, path.join(dir, f));
      } finally { await rm(part, { force: true }); }
      log(`  copied ${f} from ${host}`);
    } else if (!far.has(f)) {
      await copy(path.join(dir, f), `${host}:${there}/${f}`);
      log(`  copied ${f} to ${host}`);
    }
  }
  if (mayPrune) await prune(dir, log);
  const drop = [...far.keys()].filter((f) => gone.has(f));
  if (drop.length) { await ssh(`cd ${q(there)} && rm -- ${drop.map(q).join(' ')}`); log(`  pruned on ${host}: ${drop.join(' ')}`); }
  // The outcome, not the copying: both folders list the same files at the same sizes.
  const a = await dumpsIn(dir), b = await listThere();
  const flat = (m) => JSON.stringify([...m].sort());
  if (flat(a) !== flat(b)) throw new Error(`the copies here and on ${host} still differ`);
  log(`the same ${a.size} dumps are here and on ${host}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [dir, host, there] = process.argv.slice(2);
  if (!there) { console.error('usage: copies.mjs <dir> <host> <dir there>'); process.exit(2); }
  let mayPrune = true;
  if (process.env.SUPABASE_URL) {   // after a dump with implausible counts nothing is dropped anywhere
    const { api } = await import('./api.mjs'), { ledger } = await import('./claim.mjs');
    mayPrune = !(await ledger(api({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_KEY })).read()).state?.dump?.odd;
  }
  try { await sync(dir, host, there, { mayPrune }); } catch (e) { console.error(e.message); process.exitCode = e.unreachable ? 75 : 1; }
}
