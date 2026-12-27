// The copy's index: history.jsonl, one line per change ever seen, only ever appended to.
//   {at, op: 'put', bucket, name, version, sha256, size, type, cache}   this version of the file is in files/
//   {at, op: 'gone', bucket, name}                                      it was no longer in Supabase
// Replaying it up to a moment gives the buckets as they were then. The bytes are in files/<aa>/<sha256>, and nothing
// removes one, so a file deleted or replaced in Supabase stays restorable.
import { appendFileSync, existsSync, readFileSync, truncateSync } from 'node:fs';
import path from 'node:path';

export const keyOf = (e) => `${e.bucket}/${e.name}`;
export const blobPath = (dir, sha256) => path.join(dir, 'files', sha256.slice(0, 2), sha256);
const file = (dir) => path.join(dir, 'history.jsonl');

export function readHistory(dir) {
  if (!existsSync(file(dir))) return [];
  return readFileSync(file(dir), 'utf8').split('\n').filter(Boolean).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error(`history.jsonl line ${i + 1} is not JSON`); }
  });
}

// A run killed while writing leaves half a line at the end; the next append would join onto it.
export function dropTornLine(dir) {
  if (!existsSync(file(dir))) return;
  const buf = readFileSync(file(dir));
  const end = buf.lastIndexOf(10) + 1;
  if (end < buf.length) truncateSync(file(dir), end);
}

export const append = (dir, events) => {
  if (events.length) appendFileSync(file(dir), events.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600, flush: true });
};

// The files as they stood at `at` (an ISO time; every change when omitted): Map of bucket/name -> its put event.
export function stateAt(events, at = null) {
  const until = at === null ? Infinity : Date.parse(at);
  if (Number.isNaN(until)) throw new Error(`not a time: ${at}`);
  const state = new Map();
  for (const e of events) {
    if (Date.parse(e.at) > until) continue;
    if (e.op === 'put') state.set(keyOf(e), e);
    else if (e.op === 'gone') state.delete(keyOf(e));
    else throw new Error(`unknown history line: ${JSON.stringify(e)}`);
  }
  return state;
}
