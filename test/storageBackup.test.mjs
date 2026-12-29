// The Storage backup (storage-backup/) run as it really runs, against a local stand-in for Supabase Storage.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = path.resolve(import.meta.dirname, '../storage-backup');
const md5 = (b) => createHash('md5').update(b).digest('hex');
const sha = (b) => createHash('sha256').update(b).digest('hex');
let store, server, base, root, dir, envFile, hits, before, cloud, buckets;

const put = (name, body, extra = {}, bucket = 'pics') => {
  const bytes = Buffer.from(body);
  store.set(`${bucket}/${name}`, { bucket, name, bytes, version: randomUUID(), etag: `"${md5(bytes)}"`, size: bytes.length, type: 'image/jpeg', cache: 'no-cache', ...extra });
};

beforeEach(async () => {
  store = new Map(); hits = []; before = null; cloud = new Map(); buckets = null;
  server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), url = new URL(req.url, 'http://x');
    hits.push(`${req.method} ${url.pathname}`);
    const send = (code, obj) => { res.writeHead(code); res.end(Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
    if (await before?.(req, res, url)) return;
    if (url.pathname.startsWith('/s3')) {                         // the cloud bucket: S3, a listing two to a page
      if (!/^AWS4-HMAC-SHA256 Credential=id\/\d{8}\/auto\/s3\/aws4_request, .*Signature=[0-9a-f]{64}$/.test(req.headers.authorization)
          || req.headers['x-amz-content-sha256'] !== sha(body)) return send(403, {});
      const key = url.pathname.slice(4);
      if (req.method === 'PUT') { cloud.set(key, body); return send(200, {}); }
      if (key) return cloud.has(key) ? send(200, cloud.get(key)) : send(404, {});
      const keys = [...cloud.keys()].filter((k) => k.startsWith(url.searchParams.get('prefix'))).sort();
      const from = Number((url.searchParams.get('continuation-token') || '').replace('a+&/', '') || 0);
      return send(200, Buffer.from(`<ListBucketResult><IsTruncated>${from + 2 < keys.length}</IsTruncated><NextContinuationToken>a+&amp;/${from + 2}</NextContinuationToken>`
        + keys.slice(from, from + 2).map((k) => `<Contents><Key>${k}</Key><Size>${cloud.get(k).length}</Size></Contents>`).join('') + '</ListBucketResult>'));
    }
    if (url.pathname === '/storage/v1/bucket') {
      return send(200, (buckets || [...new Set([...store.values()].map((o) => o.bucket))]).map((id) => ({ id })));
    }
    if (url.pathname === '/auth/v1/token') {
      return JSON.parse(body).password === 'pw' ? send(200, { access_token: 'tok' }) : send(400, { error: 'invalid login' });
    }
    const signed = url.pathname.match(/^\/signed\/(.+)$/);
    if (signed) { store.set(signed[1], { body, headers: req.headers }); return send(200, {}); }
    const sign = decodeURIComponent(url.pathname).match(/^\/storage\/v1\/object\/upload\/sign\/(.+)$/);
    if (sign && req.headers.authorization === 'Bearer key') return send(200, { url: `/up/${encodeURIComponent(sign[1])}` });
    const up = url.pathname.match(/^\/storage\/v1\/up\/(.+)$/);
    if (up) {
      const [bucket, ...name] = decodeURIComponent(up[1]).split('/');
      put(name.join('/'), body, { type: req.headers['content-type'] }, bucket); return send(200, {});
    }
    if (!['Bearer tok', 'Bearer key'].includes(req.headers.authorization)) return send(401, { message: 'no token' });
    const list = url.pathname.match(/^\/storage\/v1\/object\/list-v2\/(.+)$/);
    if (list) {
      const all = [...store.values()].filter((o) => o.bucket === list[1]).sort((a, b) => (a.name < b.name ? -1 : 1));
      const from = Number(JSON.parse(body).cursor || 0), page = all.slice(from, from + 2);     // two to a page
      return send(200, { hasNext: from + 2 < all.length, nextCursor: String(from + 2), folders: [], objects: page.map((o) => ({
        name: o.name, version: o.version, metadata: { eTag: o.etag, size: o.size, mimetype: o.type, cacheControl: o.cache } })) });
    }
    const one = decodeURIComponent(url.pathname).match(/^\/storage\/v1\/object\/(info\/)?authenticated\/(.+)$/);
    const o = one && store.get(one[2]);
    if (!o) return send(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
    if (one[1]) return send(200, { version: o.version, size: o.size, etag: o.etag, content_type: o.type, cache_control: o.cache });
    return send(200, o.bytes);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = mkdtempSync(path.join(os.tmpdir(), 'storage-backup-')); dir = path.join(root, 'copy');
  envFile = path.join(root, 'login.env');
  writeFileSync(envFile, `SUPABASE_URL=${base}\nSUPABASE_PUBLISHABLE_KEY=pub\nSUPABASE_SVC_EMAIL=e\nSUPABASE_SVC_PASSWORD=pw\n`);
});
afterEach(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });

const node = (script, args, { input = '', env = {} } = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(HERE, script), ...args], { env: { ...process.env, STORAGE_BACKUP_WAITS: '5,5', STORAGE_BACKUP_SPARE: '0', ...env } });
  let out = '', err = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
  p.stdin.end(input);
  p.on('close', (code) => resolve({ code, out, err }));
});
const backup = (buckets = ['pics'], env) => node('backup.mjs', [dir, envFile, ...buckets], { env });
const list = async (...args) => (await node('restore.mjs', ['list', dir, ...args])).out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const blob = (body) => path.join(dir, 'files', sha(body).slice(0, 2), sha(body));
const downloads = () => hits.filter((h) => h.startsWith('GET /storage/v1/object/authenticated/')).length;
const ok = (r) => assert.equal(r.code, 0, r.out + r.err);
const three = () => { put('a/1.jpg', 'one'); put('a/2.jpg', 'two'); put('b/3 é#?.jpg', 'three'); };

describe('copying', () => {
  test('takes every page of every bucket, and gives back the same bytes', async () => {
    three(); put('a/1.jpg', 'other bucket', {}, 'more');
    ok(await backup(['pics', 'more']));
    const r = await node('restore.mjs', ['extract', dir, path.join(root, 'out')]);
    ok(r); assert.match(r.out, /4 of 4/);
    for (const [k, o] of store) assert.deepEqual(readFileSync(path.join(root, 'out', k)), o.bytes);
  });
  test('downloads nothing when nothing changed', async () => {
    three(); ok(await backup()); hits = [];
    ok(await backup()); assert.equal(downloads(), 0);
  });
  test('only ever reads from Supabase', async () => {
    three(); await backup(); store.delete('pics/a/1.jpg'); await backup();
    for (const h of hits) assert.match(h, /^GET |^POST \/auth\/v1\/token$|^POST \/storage\/v1\/object\/list-v2\//);
  });
  test('a file deleted or replaced in Supabase stays, as it was before', async () => {
    three(); ok(await backup());
    const then = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    store.delete('pics/a/2.jpg'); put('a/1.jpg', 'one, edited');
    ok(await backup());
    assert.deepEqual((await list()).map((e) => e.name).sort(), ['a/1.jpg', 'b/3 é#?.jpg']);
    ok(await node('restore.mjs', ['extract', dir, path.join(root, 'old'), '--at', then]));
    assert.equal(readFileSync(path.join(root, 'old/pics/a/2.jpg'), 'utf8'), 'two');
    assert.equal(readFileSync(path.join(root, 'old/pics/a/1.jpg'), 'utf8'), 'one');
    assert.deepEqual((await list('--prefix', 'a/')).map((e) => e.sha256), [sha('one, edited')]);
  });
  test('a file deleted and put back is there again', async () => {
    three(); await backup(); store.delete('pics/a/2.jpg'); await backup(); put('a/2.jpg', 'two'); ok(await backup());
    assert.equal((await list()).length, 3);
  });
  test('a run killed partway keeps what it had, and half a line does not spoil the index', async () => {
    three(); ok(await backup());
    const index = path.join(dir, 'history.jsonl'), lines = readFileSync(index, 'utf8').split('\n').filter(Boolean);
    writeFileSync(index, lines.slice(0, 2).join('\n') + '\n' + lines[2].slice(0, 40)); hits = [];
    ok(await backup());
    assert.equal(downloads(), 1); assert.equal((await list()).length, 3);
  });
});

describe('what goes wrong is reported', () => {
  test('a passing server error and a dropped connection are retried', async () => {
    three(); let n = 0;
    before = (req, res, url) => {
      if (!url.pathname.endsWith('/a/1.jpg')) return false;
      n++;
      if (n === 1) { res.writeHead(503); res.end('busy'); return true; }
      if (n === 2) { res.writeHead(200, { 'content-length': 100 }); res.write('on'); setTimeout(() => res.destroy(), 5); return true; }
      return false;
    };
    ok(await backup()); assert.equal(n, 3); assert.equal((await list()).length, 3);
  });
  test('bytes that are not what Supabase describes are never kept, and the other files still are', async () => {
    three(); put('a/bad.jpg', 'xxxx', { etag: `"${md5('yyyy')}"` });
    const r = await backup();
    assert.equal(r.code, 1); assert.match(r.err, /a\/bad\.jpg/);
    assert.equal((await list()).length, 3); assert.ok(!existsSync(blob('xxxx')));
    put('a/bad.jpg', 'yyyy'); ok(await backup()); assert.equal((await list()).length, 4);
  });
  test('a file uploaded in parts is checked by its size', async () => {
    put('v.mov', 'video', { etag: '"0123-2"' }); ok(await backup());
    put('w.mov', 'video', { etag: '"0123-2"', size: 9 }); assert.equal((await backup()).code, 1);
  });
  test('a file replaced or deleted after the listing is taken as it now is, or left out', async () => {
    three();
    let once = false;
    before = (req, res, url) => {
      if (!once && url.pathname.includes('/authenticated/')) { once = true; put('a/1.jpg', 'newer'); store.delete('pics/a/2.jpg'); }
      return false;
    };
    ok(await backup());
    const got = await list();
    assert.equal(got.find((e) => e.name === 'a/1.jpg').version, store.get('pics/a/1.jpg').version);
    assert.ok(existsSync(blob('newer')));
  });
  test('a bucket that lists as empty fails, and nothing is marked deleted', async () => {
    three(); await backup(); store.clear();
    const r = await backup();
    assert.equal(r.code, 1); assert.match(r.err, /no files at all/); assert.equal((await list()).length, 3);
  });
  test('one bucket failing does not stop the next', async () => {
    three(); const r = await backup(['empty', 'pics']);
    assert.equal(r.code, 1); assert.equal((await list()).length, 3);
  });
  test('a refused login fails', async () => {
    three(); writeFileSync(envFile, readFileSync(envFile, 'utf8').replace('pw', 'no'));
    const r = await backup(); assert.equal(r.code, 1); assert.match(r.err, /invalid login/);
  });
  test('many files deleted at once are recorded and reported', async () => {
    for (let i = 0; i < 12; i++) put(`${i}.jpg`, `n${i}`);
    await backup(); store.delete('pics/0.jpg'); ok(await backup());
    for (let i = 1; i < 8; i++) store.delete(`pics/${i}.jpg`);
    const r = await backup(); assert.equal(r.code, 1); assert.match(r.err, /7 of its 11 files were deleted/);
    ok(await backup());
  });
  test('files that would fill the disk are not fetched', async () => {
    three(); put('huge.mov', 'x', { size: 1e18 });
    const r = await backup(); assert.equal(r.code, 1); assert.match(r.err, /do not fit/); assert.equal(downloads(), 0);
  });
  test('a missing or damaged stored file is reported and fetched again', async () => {
    three(); await backup(); rmSync(blob('one')); writeFileSync(blob('two'), 'tw0');
    const r = await backup(['pics'], { STORAGE_BACKUP_REREAD_ALL: '1' });
    assert.equal(r.code, 1); assert.match(r.err, /a\/1\.jpg was missing/); assert.match(r.err, /a\/2\.jpg was damaged/);
    assert.equal(readFileSync(blob('one'), 'utf8'), 'one'); assert.equal(readFileSync(blob('two'), 'utf8'), 'two');
    ok(await backup(['pics'], { STORAGE_BACKUP_REREAD_ALL: '1' }));
  });
  test('two runs never overlap, and a lock left by a dead one does not block', async () => {
    three(); await backup();
    writeFileSync(path.join(dir, 'lock'), String(process.pid)); assert.equal((await backup()).code, 75);
    writeFileSync(path.join(dir, 'lock'), '999999'); ok(await backup());
    assert.ok(!readdirSync(dir).includes('lock'));
  });
  test('an index that cannot be read stops the run', async () => {
    three(); await backup(); appendFileSync(path.join(dir, 'history.jsonl'), 'rubbish\n');
    assert.equal((await backup()).code, 1);
  });
});

describe('restoring', () => {
  test('uploads each file, with its type, to the address it was given', async () => {
    three(); await backup();
    const lines = (await list()).map((e) => JSON.stringify({ name: e.name, url: `${base}/signed/${e.sha256}`, sha256: e.sha256, type: e.type, cache: e.cache }));
    const r = await node('restore.mjs', ['put', dir], { input: lines.join('\n') + '\n' });
    ok(r); assert.match(r.out, /3 uploaded, 0 failed/);
    const got = store.get(sha('two'));
    assert.equal(got.body.toString(), 'two'); assert.equal(got.headers['content-type'], 'image/jpeg'); assert.equal(got.headers['cache-control'], 'no-cache');
  });
  test('a damaged copy is never handed out as good', async () => {
    three(); await backup(); writeFileSync(blob('one'), '0ne');
    const e = (await list()).find((x) => x.name === 'a/1.jpg');
    const p = await node('restore.mjs', ['put', dir], { input: JSON.stringify({ ...e, url: `${base}/signed/x` }) + '\n' });
    assert.equal(p.code, 1); assert.ok(!store.has('x'));
    const x = await node('restore.mjs', ['extract', dir, path.join(root, 'out')]);
    assert.equal(x.code, 1); assert.match(x.out, /2 of 3/);
  });
  test('extract writes nothing outside its folder and overwrites nothing', async () => {
    three(); await backup();
    appendFileSync(path.join(dir, 'history.jsonl'), JSON.stringify({ at: new Date(0).toISOString(), op: 'put', bucket: 'pics', name: '../../../escaped', version: 'v', sha256: sha('one'), size: 3 }) + '\n');
    const out = path.join(root, 'x/out');
    assert.equal((await node('restore.mjs', ['extract', dir, out])).code, 1);
    assert.ok(!existsSync(path.join(root, 'escaped')));
    assert.match((await node('restore.mjs', ['extract', dir, out])).out, /0 of 4/);
  });

  // bin/restore-storage with a stand-in for ssh that runs the rented Mac's half here.
  const restore = (...args) => tool('--from', 'rented', ...args);
  const tool = (...args) => new Promise((resolve) => {
    const home = path.join(root, 'home'), bin = path.join(root, 'bin');
    if (!existsSync(home)) {
      for (const d of [bin, `${home}/.local/node/bin`, `${home}/.local/share/storage-backup/release`]) mkdirSync(d, { recursive: true });
      symlinkSync(process.execPath, `${home}/.local/node/bin/node`);
      symlinkSync(HERE, `${home}/.local/share/storage-backup/release/storage-backup`);
      symlinkSync(dir, `${home}/storage-backup`);
      writeFileSync(`${bin}/ssh`, `#!/bin/sh\ncd '${home}' && exec sh -c "$4"\n`, { mode: 0o755 });
      writeFileSync(path.join(root, 'key.env'), `SUPABASE_URL=${base}\nSUPABASE_KEY=key\n`);
    }
    const p = spawn(process.execPath, [path.join(HERE, '../bin/restore-storage'), ...args],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DATA_LAYER_ENV: path.join(root, 'key.env'), STORAGE_CLOUD_ENV: cloudEnvFile() } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
  test('bin/restore-storage puts back what is missing, and only says so without --go', async () => {
    three(); ok(await backup()); store.delete('pics/a/1.jpg'); store.delete('pics/b/3 é#?.jpg'); put('a/2.jpg', 'edited');
    const dry = await restore(); ok(dry);
    assert.match(dry.out, /2 to upload/); assert.equal(store.size, 1);
    const r = await restore('--go'); ok(r);
    assert.equal(store.get('pics/a/1.jpg').bytes.toString(), 'one'); assert.equal(store.get('pics/a/1.jpg').type, 'image/jpeg');
    assert.equal(store.get('pics/b/3 é#?.jpg').bytes.toString(), 'three');
    assert.equal(store.get('pics/a/2.jpg').bytes.toString(), 'edited', 'a file that is still there is left alone');
  });
  test('--at with --replace brings back a file deleted long ago and an older version', async () => {
    three(); ok(await backup()); const then = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    store.delete('pics/a/1.jpg'); put('a/2.jpg', 'edited'); await backup();
    assert.match((await restore()).out, / 0 to upload/);
    ok(await restore('--at', then, '--prefix', 'a/', '--replace', '--go'));
    assert.equal(store.get('pics/a/1.jpg').bytes.toString(), 'one'); assert.equal(store.get('pics/a/2.jpg').bytes.toString(), 'two');
  });
});

// ---- the encrypted copy in the cloud -------------------------------------------------------------------------------
const cloudEnv = () => ({ AWS_ENDPOINT_URL_S3: base, AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret', BUCKET_NAME: 's3', BACKUP_KEY: 'ab'.repeat(32) });
const cloudEnvFile = () => {
  const f = path.join(root, 'cloud.env');
  writeFileSync(f, Object.entries(cloudEnv()).map(([k, v]) => `${k}=${v}\n`).join('')); return f;
};
const cenv = (more = {}) => ({ ...cloudEnv(), SUPABASE_URL: base, SUPABASE_KEY: 'key', OPS_MACHINE: 'here', ...more });
const toCloud = (more) => node('backup.mjs', ['cloud'], { env: cenv(more) });
const listCloud = async (...args) => (await node('restore.mjs', ['list', 'cloud', ...args], { env: cenv() })).out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const under = (p) => [...cloud.keys()].filter((k) => k.startsWith(p));

describe('the cloud copy', () => {
  test('takes every bucket there is, and gives back the same bytes', async () => {
    three(); put('talk.jsonl', 'a transcript', {}, 'transcripts'); ok(await toCloud());
    put('new.bin', 'later', {}, 'made-since'); ok(await toCloud());
    ok(await node('restore.mjs', ['extract', 'cloud', path.join(root, 'out')], { env: cenv() }));
    for (const [k, o] of store) assert.deepEqual(readFileSync(path.join(root, 'out', k)), o.bytes);
  });
  test('holds nothing readable: not the bytes, a name, or the hash of a file', async () => {
    put('private-name.jsonl', 'a very private transcript', {}, 'transcripts'); ok(await toCloud());
    const all = [...cloud].map(([k, v]) => k + v.toString('latin1')).join('\n');
    for (const secret of ['very private', 'private-name', 'transcripts', sha('a very private transcript')]) assert.ok(!all.includes(secret), secret);
  });
  test('downloads and stores nothing again when nothing changed, and never deletes', async () => {
    three(); ok(await toCloud()); const files = under('files/').length; hits = [];
    ok(await toCloud());
    assert.equal(downloads(), 0); assert.equal(under('files/').length, files); assert.equal(under('history/').length, 1);
    assert.ok(!hits.some((h) => h.startsWith('DELETE')));
  });
  test('a file deleted or replaced stays, as of before', async () => {
    three(); ok(await toCloud()); const then = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    store.delete('pics/a/1.jpg'); put('a/2.jpg', 'edited'); ok(await toCloud());
    assert.equal((await listCloud()).length, 2);
    assert.deepEqual((await listCloud('--at', then)).map((e) => e.sha256).sort(), [sha('one'), sha('two'), sha('three')].sort());
  });
  test('two machines copying at once leave one good copy', async () => {
    three(); const [a, b] = await Promise.all([toCloud({ OPS_MACHINE: 'fly' }), toCloud({ OPS_MACHINE: 'mac' })]);
    ok(a); ok(b); assert.equal((await listCloud()).length, 3); hits = []; ok(await toCloud()); assert.equal(downloads(), 0);
  });
  test('a stored file altered or lost is reported and stored again', async () => {
    three(); ok(await toCloud());
    const [x, y] = under('files/'); cloud.delete(x); const v = Buffer.from(cloud.get(y)); v[v.length - 1] ^= 1; cloud.set(y, v);
    const r = await toCloud({ STORAGE_BACKUP_REREAD_ALL: '1' });
    assert.equal(r.code, 1); assert.match(r.err, /was missing/); assert.match(r.err, /was damaged/);
    ok(await toCloud({ STORAGE_BACKUP_REREAD_ALL: '1' }));
  });
  test('the wrong key fails, and adds nothing', async () => {
    three(); ok(await toCloud()); const n = cloud.size;
    const r = await toCloud({ BACKUP_KEY: 'cd'.repeat(32) }); assert.notEqual(r.code, 0); assert.equal(cloud.size, n);
  });
  test('a bucket emptied is reported, except those swept on purpose; one that is gone is reported once', async () => {
    three(); put('c.m4a', 'clip', {}, 'voice-clips'); buckets = ['pics', 'voice-clips', 'never-used']; ok(await toCloud());
    store.delete('voice-clips/c.m4a'); ok(await toCloud());
    const kept = store; store = new Map(); assert.match((await toCloud()).err, /pics: Supabase lists no files at all/);
    store = kept; buckets = ['voice-clips'];
    assert.match((await toCloud()).err, /pics: the bucket itself is no longer/); ok(await toCloud());
  });
  test('most of a bucket deleted fails the run, except in one swept on purpose', async () => {
    const swept = ['voice-clips', 'voice-attachments', 'rented-desk', 'image-edits'];
    three(); buckets = ['pics', ...swept];
    for (const b of buckets) for (let i = 0; i < 7; i++) put(`s${i}.jpg`, `${b}${i}`, {}, b);
    ok(await toCloud());
    for (const b of swept) for (let i = 0; i < 6; i++) store.delete(`${b}/s${i}.jpg`);
    ok(await toCloud());
    for (let i = 0; i < 6; i++) store.delete(`pics/s${i}.jpg`);
    const r = await toCloud(); assert.equal(r.code, 1); assert.match(r.err, /pics: 6 of its \d+ files were deleted/);
  });
  test('bin/restore-storage puts back from it', async () => {
    three(); ok(await toCloud()); store.delete('pics/a/1.jpg');
    writeFileSync(path.join(root, 'key.env'), `SUPABASE_URL=${base}\nSUPABASE_KEY=key\n`);
    const r = await new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(HERE, '../bin/restore-storage'), '--go'],
        { env: { ...process.env, DATA_LAYER_ENV: path.join(root, 'key.env'), STORAGE_CLOUD_ENV: cloudEnvFile() } });
      let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); p.on('close', (code) => resolve({ code, out, err: '' }));
    });
    ok(r); assert.equal(store.get('pics/a/1.jpg').bytes.toString(), 'one');
  });
});

describe('whose turn it is to make the cloud copy', () => {
  const at = (time) => ({ STORAGE_BACKUP_NOW: `2030-01-0${time}Z` });
  const marker = (time) => cloud.set(`runs/2030-01-0${time.replace(':', '-')}-00-000Z_fly`, Buffer.from('x'));
  const due = async (time) => (await node('due.mjs', ['10:00'], { env: cenv(at(time)) })).code;
  test('due until a good run has begun since the last 10:00', async () => {
    assert.equal(await due('2T11:00'), 0);
    marker('2T10:20'); assert.equal(await due('2T13:00'), 3); assert.equal(await due('3T09:59'), 3); assert.equal(await due('3T10:01'), 0);
  });
  test('a run with a failure does not count as made', async () => {
    three(); put('bad.jpg', 'x', { etag: `"${md5('y')}"` }); assert.equal((await toCloud()).code, 1); assert.equal(under('runs/').length, 0);
    store.delete('pics/bad.jpg'); ok(await toCloud()); assert.equal(under('runs/').length, 1);
  });
  const script = (args, more = {}) => new Promise((resolve) => {
    writeFileSync(path.join(root, 'key.env'), `SUPABASE_URL=${base}\nSUPABASE_KEY=key\nOTHER=$(touch ${root}/ran)\n`);
    writeFileSync(path.join(root, 'ops'), `#!/bin/sh\necho "$1|$2|$3" >> '${root}/ops.log'\n`, { mode: 0o755 });
    const p = spawn('bash', [path.join(HERE, 'run-cloud.sh'), ...args], { env: { ...process.env, FLY_APP_NAME: '', STORAGE_BACKUP_WAITS: '5,5',
      DATA_LAYER_ENV: path.join(root, 'key.env'), STORAGE_CLOUD_ENV: cloudEnvFile(), OPS: path.join(root, 'ops'), ...more } });
    let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); p.on('close', (code) => resolve({ code, out, err: '' }));
  });
  test('the MacBook makes the copy when Fly has not, and reports that; once made, it does nothing', async () => {
    three(); ok(await script(['--fallback']));
    assert.equal((await listCloud()).length, 3);
    assert.match(readFileSync(path.join(root, 'ops.log'), 'utf8'), /^error\|storage-cloud-backup\|the MacBook is making/);
    hits = []; ok(await script(['--fallback']));
    assert.ok(!hits.some((h) => h.includes('/storage/v1/'))); assert.equal(readFileSync(path.join(root, 'ops.log'), 'utf8').split('\n').length, 2);
    assert.ok(!existsSync(path.join(root, 'ran')), 'the settings files are never run as shell');
  });
  test('Fly making it reports nothing', async () => {
    three(); ok(await script([])); assert.ok(!existsSync(path.join(root, 'ops.log')));
  });
  test('a cloud that cannot be read is a failure, not a day already done', async () => {
    before = (req, res, url) => { if (!url.pathname.startsWith('/s3')) return false; res.writeHead(403); res.end(); return true; };
    const r = await script(['--fallback']); assert.notEqual(r.code, 0);
  });
});
