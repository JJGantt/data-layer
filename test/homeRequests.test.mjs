// Which machine answers a home request, and when a HomePods failure on the Pi goes to the Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import { retryOnMac, forMac } from '../dist/homeRequests.js';

const unreached = { ok: false, error: 'RuntimeError: no HomePod answered on the network' };

test('a HomePods request the Pi could not reach a speaker for is retried on the Mac', () => {
  assert.equal(retryOnMac('homepods', { op: 'play' }, unreached), true);
});

test('only once, only HomePods, only that failure', () => {
  assert.equal(retryOnMac('homepods', { op: 'play', on: 'mac' }, unreached), false);
  assert.equal(retryOnMac('roomba', { op: 'start' }, unreached), false);
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ok: true, text: 'playing' }), false);
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ok: false, error: 'TimeoutError (the HomePod did not answer in time)' }), false);
});

test('the Mac alone answers Mac-only kinds and rows sent to it', () => {
  assert.equal(forMac({ kind: 'music_app', args: {} }), true);
  assert.equal(forMac({ kind: 'homepods', args: { op: 'play', on: 'mac' } }), true);
  assert.equal(forMac({ kind: 'homepods', args: { op: 'play' } }), false);
  assert.equal(forMac({ kind: 'roomba', args: null }), false);
});
