// The backup file: a .tar.gz of one <table>.jsonl per table, _auth_users.jsonl and _manifest.txt, written and read as
// a stream so neither side ever holds a table in memory. `tar` reads it too, and this reads the ones `tar` made.
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createGunzip, createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BLOCK = 512;

function header(name, size) {
  if (Buffer.byteLength(name) > 100) throw new Error(`the name is too long for the archive: ${name}`);
  if (size >= 8 ** 11) throw new Error(`too big for the archive: ${name}`);
  const h = Buffer.alloc(BLOCK);
  const oct = (n, at, len) => h.write(`${n.toString(8).padStart(len - 1, '0')}\0`, at, 'latin1');
  h.write(name, 0);
  oct(0o600, 100, 8); oct(0, 108, 8); oct(0, 116, 8); oct(size, 124, 12); oct(Math.floor(Date.now() / 1000), 136, 12);
  h.write('        ', 148); h.write('0', 156); h.write('ustar\x0000', 257, 'latin1');
  oct(h.reduce((a, b) => a + b, 0), 148, 7);
  return h;
}
const pad = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** Write `file` from `entries`, an (async) iterable of { name, text } or { name, path, size }. An entry is read to its
 *  end before the next is asked for, so the producer may delete its file then. */
export async function writeArchive(file, entries) {
  async function* bytes() {
    for await (const e of entries) {
      const text = e.path ? null : Buffer.from(e.text), size = e.path ? e.size : text.length;
      yield header(e.name, size);
      if (text) { if (size) yield text; } else {
        let n = 0;
        for await (const c of createReadStream(e.path)) { n += c.length; yield c; }
        if (n !== size) throw new Error(`${e.name}: wrote ${n} bytes of ${size}`);
      }
      yield pad(size);
    }
    yield Buffer.alloc(2 * BLOCK);
  }
  await pipeline(Readable.from(bytes()), createGzip(), createWriteStream(file, { mode: 0o600 }));
}

/** Read an archive to its end. { bytes, sha256, manifest, files: Map name -> lines }. With `parse`, every line must be
 *  JSON. Throws on a damaged or cut-off file. */
export async function readArchive(file, { parse = true } = {}) {
  const sha = createHash('sha256'), files = new Map();
  let bytes = 0, manifest = null, ended = false;
  await pipeline(createReadStream(file), async function* (src) {
    for await (const c of src) { sha.update(c); bytes += c.length; yield c; }
  }, createGunzip(), async (src) => {
    let head = [], need = BLOCK, left = 0, padding = 0, cur = null, line = [];
    const endLine = () => { if (parse && !cur.text) JSON.parse(Buffer.concat(line).toString()); line = []; cur.lines++; };
    const close = () => {
      if (line.length && !cur.text) throw new Error(`${cur.name}: its last line is cut off`);
      if (cur.text) manifest = Buffer.concat(cur.text).toString();
      else if (cur.keep) files.set(cur.name, cur.lines);
      cur = null;
    };
    for await (const chunk of src) {
      let at = 0;
      while (at < chunk.length) {
        if (cur && left) {
          const part = chunk.subarray(at, at + left); at += part.length; left -= part.length;
          if (cur.text) cur.text.push(part);
          else if (cur.keep) {
            for (let i = 0; i < part.length;) {
              const nl = part.indexOf(10, i);
              if (nl < 0) { line.push(parse ? part.subarray(i) : part.subarray(i, i + 1)); if (!parse) line.length = 1; break; }
              if (parse) line.push(part.subarray(i, nl));
              endLine(); i = nl + 1;
            }
          }
          if (!left) close();
          continue;
        }
        if (padding) { const n = Math.min(padding, chunk.length - at); at += n; padding -= n; continue; }
        const part = chunk.subarray(at, at + need); at += part.length; need -= part.length; head.push(part);
        if (need) continue;
        const h = Buffer.concat(head); head = []; need = BLOCK;
        if (h.every((b) => b === 0)) { ended = true; continue; }
        const str = (a, b) => h.toString('utf8', a, b).replace(/\0.*$/s, '');
        const sum = h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
        if (parseInt(str(148, 156), 8) !== sum) throw new Error('the archive is damaged: a file header does not add up');
        const name = str(0, 100).replace(/^\.\//, ''), size = parseInt(str(124, 136), 8);
        left = size; padding = (BLOCK - (size % BLOCK)) % BLOCK;
        const plain = h[156] === 48 || h[156] === 0;
        cur = { name, lines: 0, keep: plain && name.endsWith('.jsonl') && !name.startsWith('._'), text: plain && name === '_manifest.txt' ? [] : null };
        if (!size) close();
      }
    }
  });
  if (!ended) throw new Error('the archive is cut off');
  return { bytes, sha256: sha.digest('hex'), manifest, files };
}

/** The manifest's own words as numbers: { tables: Map name -> rows, total, users }. */
export function parseManifest(text) {
  const [, n, rows, , users] = /^(\d+) tables, (\d+) rows(, (\d+) login accounts)?$/m.exec(text || '') || [];
  if (!n) throw new Error('the archive has no readable manifest');
  const tables = new Map(text.split('\n').filter((l) => l.includes('\t')).map((l) => l.split('\t')).map(([t, c]) => [t, Number(c)]));
  return { tables, total: Number(rows), count: Number(n), users: users === undefined ? null : Number(users) };
}

/** Prove an archive: readable to its end, every row valid JSON, and every table the manifest names there with the
 *  number of rows it says. Returns { bytes, sha256, tables, total, users }. */
export async function verifyArchive(file, opts) {
  const got = await readArchive(file, opts), m = parseManifest(got.manifest), wrong = [];
  for (const [t, rows] of m.tables) {
    const have = got.files.get(`${t}.jsonl`);
    if (have !== rows) wrong.push(`${t}: ${have === undefined ? 'missing' : `${have} rows`}, expected ${rows}`);
  }
  const sum = [...m.tables.values()].reduce((a, b) => a + b, 0);
  if (m.tables.size !== m.count || !m.count) wrong.push(`the manifest lists ${m.tables.size} tables and says ${m.count}`);
  if (sum !== m.total) wrong.push(`the manifest's rows add up to ${sum} and it says ${m.total}`);
  if (m.users !== null && got.files.get('_auth_users.jsonl') !== m.users) wrong.push('the login accounts do not match the manifest');
  if (wrong.length) throw new Error(`${file} is not a complete backup: ${wrong.join('; ')}`);
  return { bytes: got.bytes, sha256: got.sha256, ...m };
}

/** What looks wrong about a dump's row counts next to the one before it. A table being pruned to half is ordinary here;
 *  one that held 100 rows and is empty or gone, or a tenth of all rows gone in a day, is not. */
export function implausible(before, now) {
  const odd = [];
  for (const [t, n] of before.tables) {
    if (n < 100) continue;
    if (!now.tables.has(t)) odd.push(`${t} had ${n} rows and is not in this dump`);
    else if (!now.tables.get(t)) odd.push(`${t} had ${n} rows and is empty`);
  }
  if (now.total < before.total * 0.9) odd.push(`${before.total} rows became ${now.total}`);
  return odd;
}
