// share_image's upload: a transient failure is retried, a healed one is counted, a lasting one is thrown.
import { createServer } from 'node:net';
import { StorageClient } from '@supabase/storage-js';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { putFailure, putWithRetry, storeImage } from '../dist/images.js';

const net = { name: 'StorageUnknownError', message: 'fetch failed' };
const answers = (...list) => { let i = 0; const calls = []; return { calls, put: async () => { calls.push(i); return { error: list[i++] ?? null }; } }; };
let warns;
const realWarn = console.warn;
beforeEach(() => { warns = []; console.warn = (...a) => warns.push(a.join(' ')); });
afterEach(() => { console.warn = realWarn; });

describe('putWithRetry', () => {
  test('a first-try success stores once and reports nothing', async () => {
    const p = answers(null);
    await putWithRetry('a.png', p.put, [0, 0]);
    assert.equal(p.calls.length, 1);
    assert.deepEqual(warns, []);
  });

  test('a network failure healed by a retry is stored and counted as an occurrence', async () => {
    const p = answers(net, null);
    await putWithRetry('a.png', p.put, [0, 0]);
    assert.equal(p.calls.length, 2);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /storing a\.png failed \(fetch failed: after \d+ ms\); stored on try 2/);
  });

  test('a 5xx is retried too', async () => {
    const p = answers({ message: 'bad gateway', status: 502 }, null);
    await putWithRetry('a.png', p.put, [0, 0]);
    assert.equal(p.calls.length, 2);
  });

  test('a 409 on a retry means the first attempt landed', async () => {
    const p = answers(net, { message: 'The resource already exists', status: 409 });
    await putWithRetry('a.png', p.put, [0, 0]);
    assert.equal(warns.length, 1);
  });

  test('a 409 on the first try is a real failure', async () => {
    const p = answers({ message: 'The resource already exists', status: 409 });
    await assert.rejects(putWithRetry('a.png', p.put, [0, 0]), /could not store the image: The resource already exists: HTTP 409, after \d+ ms$/);
    assert.equal(p.calls.length, 1);
  });

  test('a 4xx is thrown at once, without a retry', async () => {
    const p = answers({ message: 'Invalid JWT', status: 403 });
    await assert.rejects(putWithRetry('a.png', p.put, [0, 0]), /Invalid JWT/);
    assert.equal(p.calls.length, 1);
  });

  test('a failure that outlasts every retry is thrown, and nothing is counted as healed', async () => {
    const p = answers(net, net, net, null);
    await assert.rejects(putWithRetry('a.png', p.put, [0, 0]), /could not store the image: fetch failed: after \d+ ms \(after 3 tries\)/);
    assert.equal(p.calls.length, 3);
    assert.deepEqual(warns, []);
  });
});

describe('putFailure', () => {
  const upload = (port) => new StorageClient(`http://127.0.0.1:${port}`, {}).from('b').upload('a.png', Buffer.alloc(9), { contentType: 'image/png' });
  const listen = async (onSocket) => { const s = createServer(onSocket); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s; };

  test('names a connection the server dropped, from a real upload', async () => {
    const s = await listen((c) => { c.on('error', () => {}); c.once('data', () => c.destroy()); });
    const { error } = await upload(s.address().port);
    s.close();
    assert.match(putFailure(error, 12, 9), /^fetch failed: (UND_ERR_SOCKET|ECONNRESET|EPIPE) .+, after 12 ms, sending 9 bytes$/);
  });

  test('names a refused connection, from a real upload', async () => {
    const s = await listen(() => {});
    const { port } = s.address();
    await new Promise((r) => s.close(r));
    const { error } = await upload(port);
    assert.match(putFailure(error), /^fetch failed: ECONNREFUSED/);
  });

  test('every address tried is named, and a cause that loops ends', () => {
    const a = Object.assign(new Error('v6 down'), { code: 'EHOSTUNREACH' });
    const b = Object.assign(new Error('v4 slow'), { code: 'ETIMEDOUT' });
    const both = Object.assign(new AggregateError([a, b]), { code: 'ETIMEDOUT' });
    a.cause = both;
    const text = putFailure({ message: 'fetch failed', originalError: new TypeError('fetch failed', { cause: both }) });
    assert.match(text, /EHOSTUNREACH v6 down/);
    assert.match(text, /ETIMEDOUT v4 slow/);
  });

  test('an answer from the server gives its status', () => {
    assert.equal(putFailure({ message: 'bad gateway', status: 502 }), 'bad gateway: HTTP 502');
  });
});

describe('an image given by path', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'images-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('a file that is not there is the caller\'s to correct, and every such miss has the same first line', async () => {
    const miss = (name) => storeImage({ path: path.join(dir, name) }).then(() => assert.fail('stored'), (e) => e);
    const [a, b] = [await miss('one.png'), await miss('two.png')];
    assert.equal(a.name, 'ValidationError');
    assert.ok(a.message.includes(path.join(dir, 'one.png')));
    assert.equal(a.message.split('\n')[0], b.message.split('\n')[0]);
  });

  test('a file that is there and cannot be read stays an error', async () => {
    mkdirSync(path.join(dir, 'folder.png'));
    await assert.rejects(storeImage({ path: path.join(dir, 'folder.png') }), (e) => e.name !== 'ValidationError' && e.code === 'EISDIR');
  });
});
