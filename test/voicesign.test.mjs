// The voice-fallback function signs the row it queues (supabase/functions/voice-fallback/voicesign.mjs), in
// the format voice-pipeline shared/voicesign.py verifies: the same digest for the same row, and a token
// carrying every covered field that only this request's key and contents satisfy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { voiceDigest, signVoiceRequest } from '../supabase/functions/voice-fallback/voicesign.mjs';

test('the digest is the one the worker computes', async () => {
  // The same vector as voice-pipeline worker/tests/test_signing.py and status-hub test/rowsign.test.js.
  const row = { id: '0b9f1c2e-0000-4000-8000-000000000001', transcript: 'Café — “lights” 50%\n',
    source: 'watch-cmd', always_on: false, attachments: ['a.jpg'], about_id: null };
  assert.equal(await voiceDigest(row), 'rKrPC8No-XcUkSJ4z7LRgGRqhRaqynnqllzCfi0vx_8');
});

test('a signed row carries its covered fields and a token only its key and contents satisfy', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(16).toString('base64url');
  const row = await signVoiceRequest({ id: crypto.randomUUID(), transcript: 'log a banana', source: 'watch-fallback',
    status: 'fallback', always_on: false }, seed);
  for (const k of ['transcript', 'alt_transcript', 'source', 'always_on', 'about_id', 'route']) assert.ok(k in row, k);
  const parts = row.token.split('.');
  assert.equal(parts.length, 7);
  assert.deepEqual(parts.slice(0, 4), ['voice_requests', 'v1', row.id, await voiceDigest(row)]);
  const sig = Buffer.from(parts.pop(), 'base64url');
  assert.ok(crypto.verify(null, Buffer.from(parts.join('.')), publicKey, sig));
  assert.notEqual(await voiceDigest({ ...row, transcript: 'unlock the door' }), parts[3]);
});

test('without a key nothing is signed', async () => {
  await assert.rejects(signVoiceRequest({ id: 'x', transcript: 'hi' }, ''), /VOICE_SIGNING_KEY/);
});
