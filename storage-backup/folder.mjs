// A copy kept as a folder on this machine (the frame pictures on the rented Mac): the bytes in files/<aa>/<sha256>, the
// changes in history.jsonl (history.mjs).
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { append, blobPath, dropTornLine, readHistory } from './history.mjs';

const SPARE = Number(process.env.STORAGE_BACKUP_SPARE || 10e9);      // disk left alone after a run

export function folderStore(dir) {
  const lockFile = path.join(dir, 'lock');
  return {
    atOnce: 8,
    tmp: path.join(dir, 'tmp'),
    async open() {
      await mkdir(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
      const held = await readFile(lockFile, 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
      if (held) {
        let alive = true;
        try { process.kill(Number(held), 0); } catch (e) { alive = e.code === 'EPERM'; }
        if (alive) { console.error(`another run (pid ${held}) is still going`); process.exit(75); }
        await rm(lockFile);
      }
      await writeFile(lockFile, String(process.pid), { flag: 'wx' });
      dropTornLine(dir);
    },
    close: () => rm(lockFile, { force: true }),
    history: async () => readHistory(dir),
    append: async (events) => append(dir, events),
    flush: async () => {},
    finish: async () => {},
    // What is wrong with a stored file, or null. `whole` reads it back in full.
    async check(sha, size, whole) {
      const st = await stat(blobPath(dir, sha)).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
      if (!st) return 'missing';
      if (st.size === size) {
        if (!whole) return null;
        const h = createHash('sha256');
        for await (const chunk of createReadStream(blobPath(dir, sha))) h.update(chunk);
        if (h.digest('hex') === sha) return null;
      }
      await rename(blobPath(dir, sha), `${blobPath(dir, sha)}.damaged`);
      return 'damaged';
    },
    async keep(sha, file) {
      await mkdir(path.dirname(blobPath(dir, sha)), { recursive: true });
      await rename(file, blobPath(dir, sha));
    },
    read: async (sha) => readFileSync(blobPath(dir, sha)),
    async noRoomFor(bytes) {
      const disk = await statfs(dir), free = disk.bavail * disk.bsize;
      return free < bytes + SPARE ? `${Math.round(free / 1e6)} MB free` : null;
    },
  };
}
