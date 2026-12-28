// The Watchset app's route to the ops responder (supabase/functions/workset/ops.mjs): which of its log
// lines are failures, what each report says, and that a batch counts as sent only when the responder
// took it, since the app keeps its outbox until then.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lineFailure, batchFailures, forward, ownFailure, responderUrls, MAX_LINES } from '../supabase/functions/workset/ops.mjs';

const now = new Date('2026-11-29T12:00:00Z');

describe('workset app lines', () => {
  test('a line marked level error is an error, with its fields as context', () => {
    const f = lineFailure({ ev: 'set-report-failed', level: 'error', t: '2026-11-29T11:59:00Z', build: '26',
      error: 'HTTP 400', reps: '8' }, now);
    assert.equal(f.kind, 'error');
    assert.deepEqual(f.item, { machine: 'client', service: 'workset', message: 'workset set-report-failed: HTTP 400',
      at: now.toISOString(), context: { at: '2026-11-29T11:59:00Z', build: '26', look: 'Workset README § Failure reporting',
        fields: { reps: '8' } } });
  });

  test('what the app knew goes beside the context, never marked trusted, and not when it is too big', () => {
    const diagnostic = { kind: 'crash', signal: 5, threads: [] };
    const { item } = lineFailure({ ev: 'app-crash', level: 'error', diagnostic, trusted: true }, now);
    assert.deepEqual([item.diagnostic, item.trusted, item.context.fields], [diagnostic, undefined, { trusted: true }]);
    assert.equal(lineFailure({ ev: 'app-crash', level: 'error', diagnostic: { x: 'y'.repeat(300e3) } }, now).item.diagnostic, undefined);
  });

  test('a line named -failed or -broken is a failure without a level', () => {
    assert.equal(lineFailure({ ev: 'workout-start-failed' }, now).kind, 'error');
    assert.equal(lineFailure({ ev: 'motion-broken' }, now).kind, 'error');
  });

  test('a warn line is an occurrence', () => {
    assert.equal(lineFailure({ ev: 'set-report-late', level: 'warn', waited_s: '600' }, now).kind, 'occurrence');
  });

  test('an ordinary line is not a failure', () => {
    assert.equal(lineFailure({ ev: 'capture-upload-retry', error: 'offline' }, now), null);
    assert.equal(lineFailure({ level: 'error' }, now), null);
    assert.equal(lineFailure(null, now), null);
  });

  test("this function's own 500 is dropped, since it reported it; any other status is not", () => {
    assert.equal(lineFailure({ ev: 'set-report-failed', level: 'error', error: 'HTTP 500' }, now), null);
    assert.equal(lineFailure({ ev: 'set-report-failed', level: 'error', error: 'HTTP 503' }, now).kind, 'error');
    assert.equal(lineFailure({ ev: 'set-report-failed', level: 'error', error: 'HTTP 5000' }, now).kind, 'error');
  });

  test('a batch keeps only its failures; a body that is not a batch, or too long, is refused', () => {
    assert.equal(batchFailures({ lines: [{ ev: 'a-failed' }, { ev: 'fine' }] }, now).length, 1);
    assert.deepEqual(batchFailures({ lines: [] }, now), []);
    assert.equal(batchFailures({}, now), null);
    assert.equal(batchFailures(null, now), null);
    assert.equal(batchFailures({ lines: Array(MAX_LINES + 1).fill({ ev: 'x-failed' }) }, now), null);
  });
});

describe('forwarding to the responder', () => {
  const recorder = (answers) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return { ok: a < 300, status: a };
    };
    return { calls, fetchImpl };
  };
  const err = lineFailure({ ev: 'a-failed', error: 'x' }, now);
  const occ = lineFailure({ ev: 'b', level: 'warn' }, now);

  test('errors go to /error and occurrences to /occurrence, with the token', async () => {
    const { calls, fetchImpl } = recorder([200, 200]);
    assert.equal(await forward([err, occ], { urls: ['https://r'], token: 't', fetchImpl }), true);
    assert.deepEqual(calls.map((c) => c.url), ['https://r/error', 'https://r/occurrence']);
    assert.equal(calls[0].auth, 'Bearer t');
    assert.deepEqual(calls[0].body, JSON.parse(JSON.stringify([err.item])));
  });

  test('the next URL is tried when one refuses or cannot be reached', async () => {
    const { calls, fetchImpl } = recorder([new Error('down'), 503, 200]);
    assert.equal(await forward([err], { urls: ['https://a', 'https://b', 'https://c'], token: 't', fetchImpl }), true);
    assert.equal(calls.length, 3);
  });

  test('not sent when no URL takes it, or with no token, so the app keeps the lines', async () => {
    assert.equal(await forward([err], { urls: ['https://a'], token: 't', fetchImpl: recorder([500]).fetchImpl }), false);
    assert.equal(await forward([err], { urls: ['https://a'], token: '', fetchImpl: recorder([200]).fetchImpl }), false);
  });

  test('nothing to send is sent', async () => {
    const { calls, fetchImpl } = recorder([]);
    assert.equal(await forward([], { urls: ['https://a'], token: 't', fetchImpl }), true);
    assert.equal(calls.length, 0);
  });

  test("the function's own failure is filed as supabase/workset-function", () => {
    assert.deepEqual(ownFailure('failed: boom', { path: '/x' }, now).item,
      { machine: 'supabase', service: 'workset-function', message: 'failed: boom', at: now.toISOString(), context: { path: '/x' } });
  });

  test('the Fly responder is the default URL', () => {
    assert.deepEqual(responderUrls(undefined), ['https://ops-responder.fly.dev']);
    assert.deepEqual(responderUrls('https://a, https://b'), ['https://a', 'https://b']);
  });
});
