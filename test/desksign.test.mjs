import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { payloadDigest, signCommand, signedRow } from '../dist/desksign.js';

const SEED = Buffer.alloc(32, 7).toString('base64url');
const PUB = crypto.createPublicKey(crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]), format: 'der', type: 'pkcs8' }));

test('the payload digest is the one the session hosts compute (voice-pipeline orchestrator/src/desksign.js)', () => {
  assert.equal(payloadDigest({ prompt: 'hi é', name: 'x', nested: { b: [1, null, true], a: 'z' } }),
    'L2_KzUjZ6Fah5-b8bu-gqOL-08nv7W5swEAFIgSOR-A');
});

test('a token names the table, the row and its payload, and verifies against the signer', () => {
  const now = 1_800_000_000_000;
  const row = signedRow({ id: 'c0ffee-1', kind: 'open_session', payload: { name: 'x', prompt: 'hi' } }, { key: SEED, now });
  const parts = row.token.split('.');
  assert.equal(parts.length, 8);
  assert.deepEqual(parts.slice(0, 6), ['desk_commands', 'v1', 'c0ffee-1', 'open_session', payloadDigest({ prompt: 'hi', name: 'x' }), String(now)]);
  const sig = parts.pop();
  assert.ok(crypto.verify(null, Buffer.from(parts.join('.')), PUB, Buffer.from(sig, 'base64url')));
});

test('without a key it throws instead of writing a row the hosts will refuse', () => {
  assert.throws(() => signCommand({ id: 'a', kind: 'b', payload: {} }, { key: null }), /no desk signing key/);
});
