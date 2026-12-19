// A Mac screenshot taken while the display sleeps (src/handoff.ts captureWaking).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { captureWaking } from '../dist/handoff.js';

const asleep = () => Object.assign(new Error('Command failed: /usr/sbin/screencapture'), { stderr: 'could not create image from rect\n' });
const noSleep = async () => {};

describe('captureWaking', () => {
  test('a lit display is captured once and never woken', async () => {
    let woke = 0;
    assert.equal(await captureWaking(async () => 'shot', async () => { woke++; }, 0, noSleep), 'shot');
    assert.equal(woke, 0);
  });
  test('an asleep display is woken, then captured again', async () => {
    const calls = [];
    let n = 0;
    const shot = await captureWaking(async () => { calls.push('capture'); if (n++ === 0) throw asleep(); return 'shot'; },
      async () => { calls.push('wake'); }, 0, noSleep);
    assert.equal(shot, 'shot');
    assert.deepEqual(calls, ['capture', 'wake', 'capture']);
  });
  test('still asleep after waking: the second failure is thrown', async () => {
    await assert.rejects(captureWaking(async () => { throw asleep(); }, async () => {}, 0, noSleep), /screencapture/);
  });
  test('any other failure is thrown without waking', async () => {
    let woke = 0;
    await assert.rejects(captureWaking(async () => { throw new Error('timed out'); }, async () => { woke++; }, 0, noSleep), /timed out/);
    assert.equal(woke, 0);
  });
});
