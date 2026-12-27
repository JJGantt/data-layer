// A session never drives the Mac while Jared is using it, and the drive's banner names what it is doing
// (src/handoff.ts inUseRefusal, bannerLua, bannerDownLua).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HisInput, inUseRefusal, bannerText, MAC_IN_USE_S } from '../dist/handoff.js';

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

// A Mac with one idle clock, which any input restarts, his or a session's.
function mac(idle = 0) {
  const m = { t: 10_000_000, input: 0, readable: true };
  m.input = m.t - idle * 1000;
  m.wait = (s) => { m.t += s * 1000; };
  m.touch = () => { m.input = m.t; };
  m.his = new HisInput(async () => (m.readable ? (m.t - m.input) / 1000 : null), () => m.t);
  m.click = () => m.his.own(async () => { m.wait(1); m.touch(); m.wait(0.2); });
  return m;
}

test("a session's own input does not count as his, so its next open is not refused for it", async () => {
  const m = mac(6688);
  await m.click(); m.wait(3); await m.click();
  m.wait(17);
  const idle = await m.his.idle();
  assert.ok(idle > 6688, `read ${idle}`);
  assert.equal(inUseRefusal(idle), null);
});

test('his input after, or between, a session\'s actions is his', async () => {
  const m = mac(6688);
  await m.click(); m.wait(10); m.touch(); m.wait(20);
  assert.equal(await m.his.idle(), 20);
  await m.click(); m.wait(5);
  assert.equal(await m.his.idle(), 26);   // still his touch, not the click
  assert.match(inUseRefusal(await m.his.idle()), /^not opened:/);
});

test('an action that posted nothing, or failed, leaves the reading right', async () => {
  const m = mac(400);
  await m.his.own(async () => { m.wait(1); });
  assert.equal(await m.his.idle(), 401);
  await m.click(); m.wait(2);
  await assert.rejects(m.his.own(async () => { m.wait(1); throw new Error('no window'); }));
  assert.equal(await m.his.idle(), 405);
});

test('actions sent together are run one at a time and none is taken for his', async () => {
  const m = mac(1000);
  await Promise.all([m.click(), m.click(), m.click()]);
  assert.ok(await m.his.idle() >= 1000);
});

test('an unreadable clock is never read as him being away', async () => {
  const m = mac(1000);
  m.readable = false;
  await m.click();
  assert.equal(await m.his.idle(), null);
  m.readable = true;   // the click was not seen, so it may have been him
  assert.ok(await m.his.idle() < MAC_IN_USE_S);
});
