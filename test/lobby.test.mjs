// The lobby door's iMessage goes only when the hub's email did not (src/lobby.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emailSent } from '../dist/lobby.js';

const fake = (rows, error = null) => ({ from: () => ({ select: () => {
  const q = { f: {}, eq(k, v) { this.f[k] = v; return this; },
    then(ok) { ok({ data: rows.filter((r) => Object.entries(this.f).every(([k, v]) => r[k] === v)), error }); } };
  return q;
} }) });
const row = (o) => ({ race_id: 'r1', kind: 'send', path: 'email', ok: true, skipped: false, ...o });

test('a sent email means no iMessage', async () => assert.equal(await emailSent('r1', fake([row()])), true));
test('a failed, skipped or missing email, or another race\'s, means the iMessage goes', async () => {
  for (const rows of [[], [row({ ok: false })], [row({ ok: false, skipped: true })], [row({ race_id: 'r2' })], [row({ path: 'imessage' })]]) {
    assert.equal(await emailSent('r1', fake(rows)), false);
  }
});
test('a failed read throws rather than guessing', async () => {
  await assert.rejects(emailSent('r1', fake([], { message: 'down' })), /down/);
});
