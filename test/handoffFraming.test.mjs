// Which handoffs are refused for having no framing (src/handoff.ts framingError).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { framingError } from '../dist/handoff.js';

const R = { x: 0.2, y: 0.2, w: 0.5, h: 0.6 };

describe('handoff framing', () => {
  test('mac-chrome needs a region', () => {
    assert.match(framingError('mac-chrome', {}), /give `region`/);
    assert.equal(framingError('mac-chrome', { region: R }), null);
  });
  test('mac-screen with an app needs a region; with no app it is a self-framing system dialog', () => {
    assert.match(framingError('mac-screen', { app: 'Terminal' }), /give `region`/);
    assert.equal(framingError('mac-screen', { app: 'Terminal', region: R }), null);
    assert.equal(framingError('mac-screen', {}), null);
  });
  test('pi-browser takes a selector or a region', () => {
    assert.match(framingError('pi-browser', {}), /or `selector`/);
    assert.equal(framingError('pi-browser', { selector: 'form#login' }), null);
    assert.equal(framingError('pi-browser', { region: R }), null);
  });
  test('a region outside 0-1 or with no area is refused', () => {
    assert.match(framingError('mac-chrome', { region: { x: 0, y: 0, w: 1.5, h: 1 } }), /fraction 0-1/);
    assert.match(framingError('mac-chrome', { region: { x: 0, y: 0, w: 0, h: 1 } }), /above 0/);
  });
});
