// Which of a session's Chrome tabs a mac-chrome handoff tries, in order (src/handoffAgent.ts recordedTabs).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { recordedTabs } from '../dist/handoffAgent.js';

describe('handoff session tabs', () => {
  test('distinct ids, most recently reported first, pid line skipped', () => {
    assert.deepEqual(recordedTabs('pid 50477\n448\n448\n464\n468\n464\n468\n464\n464\n'), [464, 468, 448]);
  });
  test('no ids, or only the pid line, is none', () => {
    assert.deepEqual(recordedTabs('pid 1\n'), []);
    assert.deepEqual(recordedTabs(''), []);
  });
});
