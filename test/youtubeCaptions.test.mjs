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

import { transcript, video, BotBlocked } from '../dist/youtube.js';
import { transcript as routed, video as routedVideo } from '../dist/homeRequests.js';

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

const watchPage = (player) => async () => new Response(player ? `<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>` : '<html></html>');

test('video details: a bot check throws BotBlocked, another refusal is answered with its reason, a page with no player data is an error', async (t) => {
  const page = (p) => { t.mock.restoreAll(); t.mock.method(globalThis, 'fetch', watchPage(p)); };
  page({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } });
  await assert.rejects(video('B08TbL0vkoQ'), BotBlocked);
  page({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'This video is private' } });
  assert.match(await video('B08TbL0vkoQ'), /private/);
  page(null);
  await assert.rejects(video('B08TbL0vkoQ'), (e) => !(e instanceof BotBlocked) && /no player data/.test(e.message));
  page({ playabilityStatus: { status: 'OK' }, videoDetails: { title: 'T', videoId: 'B08TbL0vkoQ', author: 'A', channelId: 'C', lengthSeconds: '61', viewCount: '5', shortDescription: 'D' } });
  assert.match(await video('B08TbL0vkoQ'), /^T\n[\s\S]*1:01[\s\S]*D$/);
});

test('bot-blocked video details are asked of the home machines; anything else is not', async () => {
  const asked = [];
  const home = async (kind, args) => { asked.push([kind, args]); return 'from home'; };
  assert.equal(await routedVideo('v1', { local: async () => { throw new BotBlocked('not a bot'); }, home }), 'from home');
  assert.deepEqual(asked, [['youtube_video', { id: 'v1' }]]);
  assert.equal(await routedVideo('v1', { local: async () => 'local', home }), 'local');
  await assert.rejects(routedVideo('v1', { local: async () => { throw new Error('answered 500'); }, home }), /500/);
  assert.equal(asked.length, 1);
});
