import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cues, lines } from '../dist/youtube.js';

test('caption cues are unescaped twice and blank cues dropped', () => {
  const xml = '<transcript><text start="1.5" dur="2">I&amp;#39;m &amp;quot;here&amp;quot;\nnow</text><text start="3" dur="1"> </text></transcript>';
  assert.deepEqual(cues(xml), [{ start: 1.5, text: `I'm "here" now` }]);
});

test('lines break at a speaker change and otherwise every ~20 seconds', () => {
  const ls = lines([
    { start: 0, text: 'a' }, { start: 5, text: 'b' }, { start: 21, text: 'c' },
    { start: 22, text: '>> d' }, { start: 23, text: 'e' },
  ]);
  assert.deepEqual(ls, [{ start: 0, text: 'a b' }, { start: 21, text: 'c' }, { start: 22, text: '>> d e' }]);
});

import { transcript, BotBlocked } from '../dist/youtube.js';
import { transcript as routed } from '../dist/homeRequests.js';

const answering = (playabilityStatus) => async () => new Response(JSON.stringify({ playabilityStatus }));

test("YouTube's bot check on this address throws BotBlocked; any other refusal is a plain error", async (t) => {
  t.mock.method(globalThis, 'fetch', answering({ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' }));
  await assert.rejects(transcript('aA4ChC9p42s'), BotBlocked);
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', answering({ status: 'LOGIN_REQUIRED', reason: 'This video is private' }));
  await assert.rejects(transcript('aA4ChC9p42s'), (e) => !(e instanceof BotBlocked) && /private/.test(e.message));
});

test('a bot-blocked transcript is asked of the home machines; anything else is not', async () => {
  const asked = [];
  const home = async (kind, args) => { asked.push([kind, args]); return 'from home'; };
  const blocked = async () => { throw new BotBlocked('not a bot'); };
  assert.equal(await routed('v1', 'en', 'king', { local: blocked, home }), 'from home');
  assert.deepEqual(asked, [['youtube_transcript', { id: 'v1', lang: 'en', query: 'king' }]]);
  assert.equal(await routed('v1', undefined, undefined, { local: async () => 'local', home }), 'local');
  await assert.rejects(routed('v1', undefined, undefined, { local: async () => { throw new Error('no captions'); }, home }), /no captions/);
  assert.equal(asked.length, 1);
});
