// A session never drives the Mac while Jared is using it, and the drive's banner names what it is doing
// (src/handoff.ts inUseRefusal, bannerLua, bannerDownLua).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inUseRefusal, bannerText, MAC_IN_USE_S } from '../dist/handoff.js';

test('refused while he has touched the Mac within the window', () => {
  for (const s of [0, 30, MAC_IN_USE_S - 1]) assert.match(inUseRefusal(s), /^not opened:/);
});

test('refused when the idle time cannot be read', () => {
  assert.match(inUseRefusal(null), /^not opened:/);
});

test('allowed once the Mac has been untouched for the whole window', () => {
  assert.equal(inUseRefusal(MAC_IN_USE_S), null);
  assert.equal(inUseRefusal(3600), null);
});

test('the banner names what the session is doing, on one line', () => {
  assert.equal(bannerText('Reading the holiday log'), 'Claude is driving this Mac: Reading the holiday log');
  assert.equal(bannerText('two\nlines'), 'Claude is driving this Mac: two lines');
  assert.equal(bannerText(''), 'Claude is driving this Mac: a session');
  assert.ok(bannerText('x'.repeat(500)).length < 130);
});

test('a drive he asked for opens at once, whatever his last input', () => {
  for (const s of [null, 0, 30, MAC_IN_USE_S - 1, 3600]) assert.equal(inUseRefusal(s, true), null);
});
