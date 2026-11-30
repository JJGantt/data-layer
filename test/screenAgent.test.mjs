import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneAccounted } from '../dist/screenAgent.js';

test('a failed share is counted only when the phone reported a freeze or leaving', () => {
  assert.equal(phoneAccounted({ why: 'no picture', frozen_ms: 13000 }), "the phone's page was frozen 13s");
  assert.equal(phoneAccounted({ why: 'closed', secs: 2, frozen_ms: null }), 'the phone left before it connected (closed)');
  assert.equal(phoneAccounted({ why: 'hidden', frozen_ms: null }), 'the phone left before it connected (hidden)');
  assert.equal(phoneAccounted({ why: 'no picture', frozen_ms: null }), '');
  assert.equal(phoneAccounted({ why: 'no picture' }), '');
  assert.equal(phoneAccounted({ frozen_ms: 'x' }), '');
  assert.equal(phoneAccounted(null), '');
  assert.equal(phoneAccounted(undefined), '');
});
