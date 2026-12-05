// share_image's upload: a transient failure is retried, a healed one is counted, a lasting one is thrown.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { putWithRetry } from '../dist/images.js';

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
    assert.match(warns[0], /storing a\.png failed \(fetch failed\); stored on try 2/);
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
    await assert.rejects(putWithRetry('a.png', p.put, [0, 0]), /could not store the image: The resource already exists$/);
    assert.equal(p.calls.length, 1);
  });

  test('a 4xx is thrown at once, without a retry', async () => {
    const p = answers({ message: 'Invalid JWT', status: 403 });
    await assert.rejects(putWithRetry('a.png', p.put, [0, 0]), /Invalid JWT/);
    assert.equal(p.calls.length, 1);
  });

  test('a failure that outlasts every retry is thrown, and nothing is counted as healed', async () => {
    const p = answers(net, net, net, null);
    await assert.rejects(putWithRetry('a.png', p.put, [0, 0]), /could not store the image: fetch failed \(after 3 tries\)/);
    assert.equal(p.calls.length, 3);
    assert.deepEqual(warns, []);
  });
});
