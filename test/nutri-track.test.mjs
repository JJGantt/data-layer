// The mirror's receiving function: who may send, what is refused, and that anything not applied is reported and not
// answered as applied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../supabase/functions/nutri-track/handler.mjs';
import { sha256Hex } from '../supabase/functions/workset/auth.mjs';

const accepted = await sha256Hex('right');
async function send({ token = 'right', method = 'POST', body = { changes: [{ kind: 'set', id: 'a', row: null }] }, apply = async (c) => ({ applied: c.map((x) => x.id), failed: [] }) } = {}) {
  const calls = [], fails = [];
  const res = await handle(new Request('https://x.test/nutri-track', { method, headers: token ? { 'x-mirror-token': token } : {}, body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }),
    { accepted, apply: (c) => { calls.push(c); return apply(c); }, fail: async (m) => { fails.push(m); } });
  return { status: res.status, body: await res.json(), calls, fails };
}

test('a batch is applied and answered with the ids that landed', async () => {
  const r = await send();
  assert.equal(r.status, 200); assert.deepEqual(r.body, { applied: ['a'] }); assert.equal(r.fails.length, 0);
});
test('a wrong or missing token reaches nothing', async () => {
  for (const token of ['wrong', '']) { const r = await send({ token }); assert.equal(r.status, 401); assert.equal(r.calls.length, 0); }
});
test('anything that is not a batch is refused', async () => {
  for (const body of ['{', 'null', {}, { changes: 'x' }, { changes: Array(201).fill({}) }]) { const r = await send({ body }); assert.equal(r.status, 400); assert.equal(r.calls.length, 0); }
  assert.equal((await send({ method: 'GET' })).status, 404);
});
test('a change that did not land is reported and left out of the answer', async () => {
  const r = await send({ apply: async () => ({ applied: [], failed: [{ id: 'a', error: 'why' }] }) });
  assert.deepEqual(r.body, { applied: [] }); assert.equal(r.fails.length, 1); assert.match(r.fails[0], /why/);
});
test('a database failure is reported and answered as one, so the sender keeps the batch', async () => {
  const r = await send({ apply: async () => { throw new Error('down'); } });
  assert.equal(r.status, 500); assert.equal(r.fails.length, 1);
});
