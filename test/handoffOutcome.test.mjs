// When a pause in his input on a handoff wakes the session that asked (src/handoffOutcome.ts), and what
// request_handoff refuses without an outcome (src/handoff.ts outcomeError).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pauseVerdict, urlReached, parseVerdict, judgePrompt } from '../dist/handoffOutcome.js';
import { outcomeError, activityMessage } from '../dist/handoff.js';

const PNG = Buffer.from('png');
function look({ url = null, urlThrows = false, done = false, judgeThrows = false } = {}) {
  const calls = { url: 0, shot: 0, judge: [] };
  return {
    calls,
    url: async () => { calls.url++; if (urlThrows) throw new Error('no grant'); return url; },
    shot: async () => { calls.shot++; return PNG; },
    judge: async (png, when) => { calls.judge.push(when); if (judgeThrows) throw new Error('claude -p failed: usage limit'); return { done, why: 'what it shows' }; },
  };
}

describe('the address', () => {
  test('matches a fragment anywhere, ignoring case and a trailing slash', () => {
    assert.ok(urlReached('https://www.walmart.com/account/', '/ACCOUNT'));
    assert.ok(urlReached('https://x.com/checkout/thank-you?id=1', 'thank-you'));
    assert.ok(!urlReached('https://x.com/login', '/account'));
    assert.ok(!urlReached(null, '/account'));
    assert.ok(!urlReached('https://x.com/', ''));
  });
});

describe('a pause', () => {
  test('a reached address wakes the session without a model', async () => {
    const l = look({ url: 'https://www.walmart.com/account' });
    const v = await pauseVerdict({ done_when: 'signed in', done_url: '/account' }, l);
    assert.deepEqual([v.wake, v.how], [true, 'url']);
    assert.equal(l.calls.judge.length, 0);
  });
  test('an address not reached, with no done_when, wakes nobody', async () => {
    const v = await pauseVerdict({ done_url: '/account' }, look({ url: 'https://www.walmart.com/login' }));
    assert.deepEqual([v.wake, v.how], [false, 'url']);
  });
  test('an address not reached falls to the screenshot when done_when is given', async () => {
    const l = look({ url: 'https://x.com/login', done: true });
    const v = await pauseVerdict({ done_when: 'the dashboard shows', done_url: '/home' }, l);
    assert.deepEqual([v.wake, v.how], [true, 'judge']);
    assert.deepEqual(l.calls.judge, ['the dashboard shows']);
  });
  test('the judge saying not done wakes nobody', async () => {
    const v = await pauseVerdict({ done_when: 'the order confirmation page' }, look({ done: false }));
    assert.deepEqual([v.wake, v.how, v.why], [false, 'judge', 'what it shows']);
  });
  test('the judge saying done wakes the session', async () => {
    const v = await pauseVerdict({ done_when: 'the order confirmation page' }, look({ done: true }));
    assert.deepEqual([v.wake, v.how], [true, 'judge']);
  });
  test('a judge that fails wakes the session, so the pause is never lost', async () => {
    const v = await pauseVerdict({ done_when: 'signed in' }, look({ judgeThrows: true }));
    assert.deepEqual([v.wake, v.how], [true, 'judge failed']);
    assert.match(v.why, /usage limit/);
  });
  test('an unreadable address is passed on when the screenshot decides', async () => {
    const v = await pauseVerdict({ done_when: 'signed in', done_url: '/account' }, look({ urlThrows: true, done: false }));
    assert.deepEqual([v.wake, v.how, v.urlError], [false, 'judge', 'no grant']);
  });
  test('an unreadable address with nothing else to check wakes the session', async () => {
    const v = await pauseVerdict({ done_url: '/account' }, look({ urlThrows: true }));
    assert.deepEqual([v.wake, v.how], [true, 'url unread']);
  });
  test('an ask from before outcomes existed wakes the session at every pause, as it did', async () => {
    const v = await pauseVerdict({ done_when: null, done_url: null }, look());
    assert.deepEqual([v.wake, v.how], [true, 'no outcome']);
  });
});

describe("the judge's answer", () => {
  test('is the JSON line inside whatever else it wrote', () => {
    assert.deepEqual(parseVerdict('sure\n{"done": true, "why": "the account page"}\n'), { done: true, why: 'the account page' });
  });
  test('without JSON or without done is an error, not a no', () => {
    assert.throws(() => parseVerdict('I think so'), /no JSON/);
    assert.throws(() => parseVerdict('{"why": "x"}'), /no done/);
  });
  test('the prompt names the file and the outcome', () => {
    const p = judgePrompt('/tmp/a/screen.png', 'the order confirmation page');
    assert.match(p, /\/tmp\/a\/screen\.png/);
    assert.match(p, /the order confirmation page/);
  });
});

describe('request_handoff', () => {
  test('is refused without done_when', () => {
    assert.match(outcomeError({}), /done_when/);
    assert.match(outcomeError({ done_url: '/account' }), /done_when/);
    assert.equal(outcomeError({ done_when: 'signed in' }), null);
  });
  test('the wake message says why the session was woken', () => {
    const r = { id: 'h1', taps: 3, typed: 1, note: 'Sign in' };
    assert.match(activityMessage(r, { how: 'judge', why: 'the account page' }), /looks reached \(the account page\)/);
    assert.match(activityMessage(r, { how: 'judge failed', why: 'usage limit' }), /could not be checked \(usage limit\)/);
    assert.doesNotMatch(activityMessage(r, { how: 'no outcome', why: '' }), /outcome you named/);
  });
});
