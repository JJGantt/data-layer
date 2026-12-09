// The usage reading the session gate measures dispatches against: both windows, or only the weekly one
// on a plan with no 5-hour limit.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { describeUsage, effectivePct } from '../dist/desk.js';

const inMin = (m) => new Date(Date.now() + m * 60000).toISOString();

describe('effectivePct', () => {
  test('is the higher of the two live windows', () => {
    assert.equal(effectivePct({ five: 16, fiveResets: inMin(100), week: 96, weekResets: inMin(6000) }), 96);
    assert.equal(effectivePct({ five: 92, fiveResets: inMin(100), week: 40, weekResets: inMin(6000) }), 92);
  });
  test('a window whose reset has passed counts as empty', () => {
    assert.equal(effectivePct({ five: 92, fiveResets: inMin(-1), week: 40, weekResets: inMin(6000) }), 40);
  });
  test('with no 5-hour window, only the weekly one counts', () => {
    assert.equal(effectivePct({ five: null, fiveResets: null, week: 0, weekResets: inMin(6000) }), 0);
    assert.equal(effectivePct({ five: null, fiveResets: null, week: 91, weekResets: inMin(6000) }), 91);
  });
});

describe('describeUsage', () => {
  test('names both windows when there are two', () => {
    assert.match(describeUsage({ five: 16, fiveResets: inMin(107), week: 96, weekResets: inMin(6327) }),
      /^5-hour 16% \(resets in 1h 4[67]m\), weekly 96% \(resets in 4d 9h\)$/);
  });
  test('names only the weekly window when there is no 5-hour one', () => {
    assert.match(describeUsage({ five: null, fiveResets: null, week: 3, weekResets: inMin(6327) }),
      /^weekly 3% \(resets in 4d 9h\)$/);
  });
});
