// Rows only the hub writes are acted on only when it signed them (src/hubsig.ts, status-hub lib/rowsign.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { verifyHubToken, digest } from '../dist/hubsig.js';
import { shareRefusal } from '../dist/screenAgent.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');

// A token in the hub's format (status-hub lib/rowsign.js).
function token(table, fields, { at = Date.now(), key = privateKey } = {}) {
  const body = [table, 'v1', ...fields, String(at), randomBytes(12).toString('base64url')].join('.');
  return `${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`;
}
const check = (t, table = 'door_commands', fields = ['unlocked']) => verifyHubToken(t, table, fields, { publicKey: PUB });

test('the hub\'s token for this table and these fields passes', () => {
  assert.equal(check(token('door_commands', ['unlocked'])), null);
});

test('no token, another command, another table, another key, an edit or an old token fails', () => {
  assert.equal(check(null), 'unsigned');
  assert.equal(check(token('door_commands', ['locked'])), 'token is for another command');
  assert.equal(check(token('screen_shares', ['unlocked'])), 'token is for another table');
  assert.equal(check(token('door_commands', ['unlocked'], { key: generateKeyPairSync('ed25519').privateKey })), 'bad signature');
  assert.equal(check(token('door_commands', ['locked']).replace('.locked.', '.unlocked.')), 'bad signature');
  assert.equal(check(token('door_commands', ['unlocked'], { at: Date.now() - 120e3 })), 'token is stale');
  assert.equal(check('a.b.c'), 'malformed token');
});

test('a screen share is answered only with the hub\'s token for its own id and offer', () => {
  const id = '7d0c6c1e-6b1a-4bbf-9d3c-1f2e3a4b5c6d';
  const offer = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
  const t = token('screen_shares', [id, digest(offer)]);
  assert.equal(shareRefusal({ id, offer, token: t }, PUB), null);
  assert.equal(shareRefusal({ id, offer }, PUB), 'unsigned');
  assert.equal(shareRefusal({ id, offer: offer + 'a=attacker\r\n', token: t }, PUB), 'token is for another command');
  assert.equal(shareRefusal({ id: '00000000-0000-0000-0000-000000000000', offer, token: t }, PUB), 'token is for another command');
});

test('the lobby tool asks the hub to start the race rather than writing the row', async () => {
  const http = await import('node:http');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { seen.push({ path: req.url, token: req.headers['x-hub-token'], body: JSON.parse(b) }); res.end('{"id":42}'); });
  });
  await new Promise((r) => srv.listen(0, r));
  process.env.HUB_URL = `http://127.0.0.1:${srv.address().port}`;
  process.env.HUB_TOKEN = 'kiosk';
  try {
    const { startRace } = await import('../dist/lobby.js');
    assert.match(await startRace('voice', 'north'), /race 42/);
    assert.deepEqual(seen, [{ path: '/api/lobby/open', token: 'kiosk', body: { reason: 'voice', door: 'north' } }]);
  } finally {
    srv.close(); delete process.env.HUB_URL; delete process.env.HUB_TOKEN;
  }
});
