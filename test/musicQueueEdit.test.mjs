// Editing the queue on the HomePods: where the queue has got to, and what a jump leaves.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { position, jumpQueue, addedQueue, LISTEN_LEAD_MS } from '../dist/musicQueueEdit.js';

const T0 = Date.parse('2026-11-30T20:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const play = (ids, removed = []) => ({ played_at: at(0), songs: ids.map((id) => ({ id })), removed });
const listen = (id, s) => ({ catalog_id: id, started_at: at(s), ended_at: null });

describe('position', () => {
  test('the newest listen of a song in the queue is where it has got to', () => {
    assert.equal(position(play(['a', 'b', 'c']), [listen('a', -3), listen('b', 200)]), 1);
  });
  test('the first song, begun before the play row was written, counts', () => {
    assert.equal(position(play(['a', 'b']), [listen('a', -5)]), 0);
  });
  test('a song from before the queue, or not in it, is ignored', () => {
    assert.equal(position(play(['a', 'b']), [listen('a', -LISTEN_LEAD_MS / 1000 - 5)]), -1);
    assert.equal(position(play(['a', 'b']), [listen('z', 10)]), -1);
    assert.equal(position(play(['a', 'b']), [listen('z', 300), listen('b', 200)]), 1);
  });
  test('a song queued twice resolves to its later place', () => {
    assert.equal(position(play(['a', 'b', 'a']), [listen('a', 400)]), 2);
  });
});

describe('jumpQueue', () => {
  test('keeps the song jumped to and everything after it, without the removed ones', () => {
    assert.deepEqual(jumpQueue(play(['a', 'b', 'c', 'd', 'e'], ['d', 'a']), 2).map((s) => s.id), ['c', 'e']);
  });
  test('the song jumped to plays even if it had been removed', () => {
    assert.deepEqual(jumpQueue(play(['a', 'b', 'c'], ['b']), 1).map((s) => s.id), ['b', 'c']);
  });
});

describe('addedQueue', () => {
  const ids = (songs) => songs.map((s) => s.id);
  const q = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const added = [{ id: 'x' }, { id: 'y' }];
  test('next goes straight after the song playing, in order', () => {
    assert.deepEqual(ids(addedQueue(q, 1, added, 'next')), ['a', 'b', 'x', 'y', 'c', 'd']);
  });
  test('end goes after the last song', () => {
    assert.deepEqual(ids(addedQueue(q, 1, added, 'end')), ['a', 'b', 'c', 'd', 'x', 'y']);
  });
  test('songs already recorded where they go are a retried add and are not spliced in twice', () => {
    const once = addedQueue(q, 1, added, 'next');
    assert.deepEqual(ids(addedQueue(once, 1, added, 'next')), ['a', 'b', 'x', 'y', 'c', 'd']);
    const atEnd = addedQueue(q, 1, added, 'end');
    assert.deepEqual(ids(addedQueue(atEnd, 1, added, 'end')), ['a', 'b', 'c', 'd', 'x', 'y']);
  });
});
