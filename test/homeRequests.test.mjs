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
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ok: false, error: 'RuntimeError: Living Room accepted the queue but did not start it within 15s' }), false);
});

const timedOut = { ok: false, error: 'TimeoutError (the HomePod did not answer in time)' };

test('a speaker that went quiet mid-command is retried on the Mac, for ops safe to send twice', () => {
  for (const op of ['play', 'status', 'volume', 'pause', 'resume']) assert.equal(retryOnMac('homepods', { op }, timedOut), true, op);
  for (const op of ['add', 'next', 'previous']) assert.equal(retryOnMac('homepods', { op }, timedOut), false, op);
  assert.equal(retryOnMac('homepods', { op: 'play', on: 'mac' }, timedOut), false);
});

test('never back to the Mac when the Mac was the one that failed', () => {
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ...timedOut, machine: 'mac' }), false);
  assert.equal(retryOnMac('homepods', { op: 'play' }, { ...unreached, machine: 'mac' }), false);
});

test('the Mac alone answers Mac-only kinds and rows sent to it', () => {
  assert.equal(forMac({ kind: 'music_app', args: {} }), true);
  assert.equal(forMac({ kind: 'homepods', args: { op: 'play', on: 'mac' } }), true);
  assert.equal(forMac({ kind: 'homepods', args: { op: 'play' } }), false);
  assert.equal(forMac({ kind: 'roomba', args: null }), false);
});
