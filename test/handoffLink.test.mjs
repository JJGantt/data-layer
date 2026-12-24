import test from 'node:test';
import assert from 'node:assert/strict';
import { linkLine } from '../dist/handoff.js';

test('a session that hands Jared a step is given the link to it', () => {
  assert.match(linkLine('7fff1d15-8f6b-4040-87b9-1be608eb53cd'), /\(https?:[^)]+\/handoff\/7fff1d15-8f6b-4040-87b9-1be608eb53cd\)/);
});
