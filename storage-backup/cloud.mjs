// A copy kept in a private S3 bucket (Tigris), encrypted here before it leaves, so the provider holds nothing readable.
// Everything it needs is in the environment: AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, BUCKET_NAME
// and BACKUP_KEY (32 bytes as hex; without it the copy is unreadable).
//   files/<HMAC of the sha256>             one file's bytes
//   history/<run>_<machine>_<n>            the changes a run saw, a part at a time (history.mjs says what a line is)
//   runs/<run>_<machine>                   written last, by a run in which nothing failed
// Each value is AES-256-GCM: 12 bytes of IV, 16 of tag, then the data, bound to its own name. A run only ever adds
// objects, under names of its own, so two machines running at once do not disturb each other.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fatal, inParallel, request } from './net.mjs';

const OVERHEAD = 28;
const hex = (algo, data) => createHash(algo).update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

export function cloudStore(env = process.env) {
  const need = ['AWS_ENDPOINT_URL_S3', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'BUCKET_NAME', 'BACKUP_KEY'].filter((k) => !env[k]);
  if (need.length) throw new Error(`not set: ${need.join(', ')}`);
  if (!/^[0-9a-f]{64}$/.test(env.BACKUP_KEY)) throw new Error('BACKUP_KEY is not 32 bytes of hex');
  const derive = (use) => Buffer.from(hkdfSync('sha256', Buffer.from(env.BACKUP_KEY, 'hex'), '', `storage-backup ${use}`, 32));
  const dataKey = derive('data'), nameKey = derive('names');
  const endpoint = new URL(env.AWS_ENDPOINT_URL_S3);

  // One S3 request, signed with AWS Signature v4.
  function s3(method, key, { query = {}, body = '' } = {}, read) {
    const pathname = `/${env.BUCKET_NAME}${key ? `/${key}` : ''}`;
    const esc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const qs = Object.keys(query).sort().map((k) => `${esc(k)}=${esc(query[k])}`).join('&');
    const date = new Date().toISOString().replace(/[-:]|\.\d+/g, ''), scope = `${date.slice(0, 8)}/auto/s3/aws4_request`;
    const sum = hex('sha256', body);
    const canonical = [method, pathname, qs, `host:${endpoint.host}`, `x-amz-content-sha256:${sum}`, `x-amz-date:${date}`, '',
      'host;x-amz-content-sha256;x-amz-date', sum].join('\n');
    const signing = ['auto', 's3', 'aws4_request'].reduce(hmac, hmac(`AWS4${env.AWS_SECRET_ACCESS_KEY}`, date.slice(0, 8)));
    const signature = hmac(signing, ['AWS4-HMAC-SHA256', date, scope, hex('sha256', canonical)].join('\n')).toString('hex');
    return request(`${endpoint.origin}${pathname}${qs && `?${qs}`}`, { method, ...(body.length && { body }), headers: {
      'x-amz-date': date, 'x-amz-content-sha256': sum,
      Authorization: `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
    } }, async (res) => {
      if (!res.ok) throw fatal(`cloud ${method} ${key || 'list'}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return read ? read(res) : res.arrayBuffer();
    });
  }
  const seal = (name, data) => {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', dataKey, iv).setAAD(Buffer.from(name));
    const body = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  };
  const unseal = (name, box) => {
    const d = createDecipheriv('aes-256-gcm', dataKey, box.subarray(0, 12)).setAAD(Buffer.from(name)).setAuthTag(box.subarray(12, OVERHEAD));
    return Buffer.concat([d.update(box.subarray(OVERHEAD)), d.final()]);
  };
  const store = (name, data) => s3('PUT', name, { body: seal(name, data) });
  const fetchBack = async (name) => unseal(name, Buffer.from(await s3('GET', name)));
  async function list(prefix) {
    const found = new Map();
    for (let token; ;) {
      const xml = await s3('GET', '', { query: { 'list-type': '2', prefix, ...(token && { 'continuation-token': token }) } }, (r) => r.text());
      if (!xml.includes('<ListBucketResult')) throw new Error(`cloud list ${prefix}: not a listing: ${xml.slice(0, 200)}`);
      for (const [, one] of xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)) {
        found.set(one.match(/<Key>(.*?)<\/Key>/s)[1], Number(one.match(/<Size>(\d+)<\/Size>/)[1]));
      }
      if (!/<IsTruncated>true</.test(xml)) return found;
      const next = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/s)?.[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      if (!next || next === token) throw new Error(`cloud list ${prefix}: it stopped partway`);
      token = next;
    }
  }

  const blobName = (sha) => `files/${hmac(nameKey, sha).toString('hex')}`;
  const run = `${new Date().toISOString().replace(/[:.]/g, '-')}_${(env.OPS_MACHINE || os.hostname()).replace(/[^\w-]/g, '-')}`;
  let part = 0, waiting = [], writing = Promise.resolve(), stored = new Map(), dir = null;

  const self = {
    atOnce: 4,                    // each holds its whole file in memory while it is encrypted
    get tmp() { return dir; },
    async open() { dir = mkdtempSync(path.join(os.tmpdir(), 'storage-backup-')); stored = await list('files/'); },
    async close() { if (dir) rmSync(dir, { recursive: true, force: true }); },
    async history() {
      const names = [...(await list('history/')).keys()].sort(), parts = new Array(names.length);
      await inParallel([...names.entries()], 8, async ([i, name]) => { parts[i] = (await fetchBack(name)).toString('utf8'); });
      return parts.flatMap((p) => p.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    },
    async append(events) {
      waiting.push(...events);
      if (waiting.length >= 500) await self.flush();
    },
    flush() {
      if (waiting.length) {
        const lines = waiting.map((e) => JSON.stringify(e) + '\n').join(''), name = `history/${run}_${String(++part).padStart(5, '0')}`;
        waiting = [];
        writing = writing.then(() => store(name, Buffer.from(lines)));
      }
      return writing;
    },
    finish: (summary) => store(`runs/${run}`, Buffer.from(summary)),
    async check(sha, size, whole) {
      const there = stored.get(blobName(sha));
      if (there === undefined) return 'missing';
      let ok = there === size + OVERHEAD;
      if (ok && whole) {
        try { ok = hex('sha256', await fetchBack(blobName(sha))) === sha; }
        catch (e) { if (!/authenticate data/.test(e.message)) throw e; ok = false; }
      }
      if (!ok) stored.delete(blobName(sha));       // so keep() writes it again
      return ok ? null : 'damaged';
    },
    async keep(sha, file) {
      const name = blobName(sha), data = await readFile(file);
      if (stored.get(name) === data.length + OVERHEAD) return;
      await store(name, data);
      stored.set(name, data.length + OVERHEAD);
    },
    read: (sha) => fetchBack(blobName(sha)),
    noRoomFor: async () => null,
    // When the last run in which nothing failed began, or null.
    async lastGoodRun() {
      const last = [...(await list('runs/')).keys()].sort().pop();
      const m = last?.match(/^runs\/(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z_(.+)$/);
      if (last && !m) throw new Error(`not a run's name: ${last}`);
      return m ? { at: new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`), machine: m[6] } : null;
    },
  };
  return self;
}
