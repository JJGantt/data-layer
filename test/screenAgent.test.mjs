import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneAccounted, inputsLost, linkDropped } from '../dist/screenAgent.js';

test('a failed share is counted only when the phone reported a freeze or leaving', () => {
  assert.equal(phoneAccounted({ why: 'no picture', frozen_ms: 13000 }), "the phone's page was frozen 13s");
  assert.equal(phoneAccounted({ why: 'closed', secs: 2, frozen_ms: null }), 'the phone left before it connected (closed)');
  assert.equal(phoneAccounted({ why: 'hidden', frozen_ms: null }), 'the phone left before it connected (hidden)');
  assert.equal(phoneAccounted({ why: 'recording', frozen_ms: null }), 'the phone left before it connected (recording)');
  assert.equal(phoneAccounted({ why: 'disconnected', first_picture_ms: 2700 }), 'the connection dropped and the phone reconnected');
  assert.equal(phoneAccounted({ why: 'closed', first_picture_ms: 2721, frozen_ms: null }), '');   // it did connect
  const shown = { why: 'closed', first_picture_ms: 2299, frozen_ms: null, inputs_sent: 21 };
  assert.equal(phoneAccounted(shown, 21), 'the phone left (closed) and its bye was lost');
  assert.equal(phoneAccounted(shown, 5), '');           // the link was dead under his taps
  assert.equal(phoneAccounted(shown, undefined), '');
  assert.equal(phoneAccounted({ ...shown, why: 'no picture' }, 21), '');
  assert.equal(phoneAccounted({ why: 'no picture', frozen_ms: null }), '');
  assert.equal(phoneAccounted({ why: 'no picture' }), '');
  assert.equal(phoneAccounted({ frozen_ms: 'x' }), '');
  assert.equal(phoneAccounted(null), '');
  assert.equal(phoneAccounted(undefined), '');
});

test('input the phone sent that the Mac never received is lost; a report without counts proves nothing', () => {
  assert.equal(inputsLost({ inputs_sent: 7 }, 0), '7 of 7 inputs the phone sent never reached the Mac');
  assert.equal(inputsLost({ inputs_sent: 5 }, 3), '2 of 5 inputs the phone sent never reached the Mac');
  assert.equal(inputsLost({ inputs_sent: 4 }, 4), '');
  assert.equal(inputsLost({ inputs_sent: 0 }, 0), '');
  assert.equal(inputsLost({ why: 'closed' }, 0), '');
  assert.equal(inputsLost(null, 0), '');
  assert.equal(inputsLost({ inputs_sent: 3 }, undefined), '');
});

test('only a drop the phone saw and replaced counts its lost taps instead of raising them', () => {
  assert.equal(linkDropped({ why: 'disconnected' }), true);
  assert.equal(linkDropped({ why: 'closed' }), false);
  assert.equal(linkDropped(null), false);
});
