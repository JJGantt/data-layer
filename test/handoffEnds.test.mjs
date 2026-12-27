// A handoff that has ended stays ended, and one no agent answered is ended by the session that asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endUnanswered, updateLive } from '../dist/handoff.js';

/** One handoffs row, with the filters these two use applied to it. */
function table(row) {
  return { row, from: () => ({ update: (fields) => {
    const tests = [];
    const run = () => { const hit = tests.every((t) => t(row)); if (hit) Object.assign(row, fields); return { data: hit ? [{ id: row.id }] : [], error: null }; };
    const q = { eq: (k, v) => (tests.push((r) => r[k] === v), q), in: (k, v) => (tests.push((r) => v.includes(r[k])), q),
      is: (k, v) => (tests.push((r) => (r[k] ?? null) === v), q), select: async () => run(), then: (ok) => ok(run()) };
    return q;
  } }) };
}

for (const status of ['done', 'cancelled', 'failed']) {
  test(`a screenshot landing on a ${status} handoff does not reopen it`, async () => {
    const t = table({ id: 'h', status });
    assert.equal(await updateLive('h', { status: 'open', seq: 3 }, t), false);
    assert.deepEqual(t.row, { id: 'h', status });
  });
}

for (const status of ['new', 'queued', 'open']) {
  test(`a ${status} handoff takes its screenshot`, async () => {
    const t = table({ id: 'h', status });
    assert.equal(await updateLive('h', { status: 'open', seq: 1 }, t), true);
    assert.equal(t.row.status, 'open');
  });
}

test('a handoff nobody claimed is failed and claimed, so the missed-row sweep does not report it again', async () => {
  const t = table({ id: 'h', status: 'new', claimed_by: null });
  await endUnanswered('h', 'no answer', t);
  assert.equal(t.row.status, 'failed');
  assert.match(t.row.claimed_by, /:unanswered$/);
});

test('one an agent claimed and never answered is failed with the claim left alone', async () => {
  const t = table({ id: 'h', status: 'new', claimed_by: 'mac' });
  await endUnanswered('h', 'no answer', t);
  assert.equal(t.row.status, 'failed');
  assert.equal(t.row.claimed_by, 'mac');
});

test('one that opened in the last moment is left open', async () => {
  const t = table({ id: 'h', status: 'open', claimed_by: 'mac' });
  await endUnanswered('h', 'no answer', t);
  assert.equal(t.row.status, 'open');
});
