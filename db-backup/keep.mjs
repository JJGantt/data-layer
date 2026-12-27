// Which dumps stay: every 1st of the month, and the latest 14 of the rest. Only files named like a dump are ever considered.
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export const KEEP = 14;
export const isDump = (f) => /^supabase-\d{4}-\d\d-\d\d\.tar\.gz$/.test(f);
export function expired(names) {
  return [...new Set(names)].filter((f) => isDump(f) && !f.endsWith('-01.tar.gz')).sort().slice(0, -KEEP);
}
/** The dumps in a folder: Map name -> bytes. */
export async function dumpsIn(dir) {
  const out = new Map();
  for (const f of (await readdir(dir)).filter(isDump).sort()) out.set(f, (await stat(path.join(dir, f))).size);
  return out;
}
export async function prune(dir, log = console.log) {
  for (const f of expired([...(await dumpsIn(dir)).keys()])) { await rm(path.join(dir, f)); log(`  pruned ${f}`); }
}
