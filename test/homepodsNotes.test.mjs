// What a successful homepods.py run reports from its text: a stuck leader is an error, a late answer an occurrence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportNotes } from '../dist/homepods.js';

function capture(fn) {
  const seen = { error: [], warn: [] };
  const orig = { error: console.error, warn: console.warn };
  console.error = (m) => seen.error.push(m);
  console.warn = (m) => seen.warn.push(m);
  try { fn(); } finally { Object.assign(console, orig); }
  return seen;
}

test('a HomePod that answered the queue late but played is an occurrence, not an error', () => {
  const s = capture(() => reportNotes('Living Room: playing\nSLOW ACK: Living Room did not answer the queue within 5s'));
  assert.deepEqual(s.error, []);
  assert.equal(s.warn.length, 1);
  assert.match(s.warn[0], /^\[homepods\] Living Room did not answer the queue within 5s/);
});

test('a stuck leader is still an error', () => {
  const s = capture(() => reportNotes('x\nLEADER STUCK: Living Room accepted the queue and did not start it; Bathroom leads instead'));
  assert.equal(s.error.length, 1);
  assert.deepEqual(s.warn, []);
});

test('a plain answer reports nothing', () => {
  const s = capture(() => reportNotes('Living Room: playing\nBathroom: playing along'));
  assert.deepEqual(s, { error: [], warn: [] });
});
