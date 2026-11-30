// The queue builder's rules: how popularity, favorites, skips and library representation weigh a draw,
// and how a queue is filled from sources by share without repeating a song.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rankWeight, skipFactor, songWeight, representation, draw, assemble, titleKey, isLive, keepVersion } from '../dist/musicQueue.js';

const P = { length: 50, artist_share: 0.2, artist_similar_share: 0.5, library_share: 0.7, rank_scale: 10, rank_exponent: 0.7,
  favorite_multiplier: 2, skip_scale: 5, similarity_floor: 0, discover_seed_artists: 40 };

// A seeded generator, so draws are repeatable.
function rng(seed = 1) { let s = seed; return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); }
const song = (id, artist, rank = 0, extra = {}) => ({ id, name: `song ${id}`, artist, rank, favorite: false, skips: 0, ...extra });
const group = (artist, weight, songs) => ({ artist, weight, load: async () => songs });

describe('weights', () => {
  test('popularity favours the top of an artist\'s order moderately and never rules a song out', () => {
    assert.equal(rankWeight(0, P), 1);
    assert.ok(rankWeight(10, P) < 1 && rankWeight(10, P) > 0.5);
    const deep = rankWeight(200, P);
    assert.ok(deep > 0.05, 'a deep cut keeps real odds');
    assert.ok(1 / deep < 10, 'the top song is less than ten times as likely as the 200th');
  });

  test('skips build up: one barely matters, ten nearly rule a song out', () => {
    assert.equal(skipFactor(0, P), 1);
    assert.ok(skipFactor(1, P) > 0.9);
    assert.ok(skipFactor(10, P) < 0.05 && skipFactor(10, P) > 0);
  });

  test('a favorite counts favorite_multiplier times', () => {
    assert.equal(songWeight(song('a', 'x', 3, { favorite: true }), P), 2 * songWeight(song('a', 'x', 3), P));
  });

  test('a played song is weighed exactly like one never played (there is no play penalty)', () => {
    assert.equal(songWeight(song('a', 'x', 5), P), rankWeight(5, P));
  });

  test('library representation grows with the square root, favorites counted extra', () => {
    assert.equal(representation(100, 0, P), 10);
    assert.equal(representation(4, 0, P), 2);
    assert.equal(representation(96, 4, P), 10);
  });
});

describe('live versions', () => {
  test('a live recording is recognised by its title or its album', () => {
    assert.ok(isLive('Can We Hang On ? (Live)'));
    assert.ok(isLive('Song - Live at the Fillmore'));
    assert.ok(isLive('Song', 'Audience (Live)'));
    assert.ok(isLive('Song', 'Live at Leeds'));
    assert.ok(!isLive('Live Forever'));
    assert.ok(!isLive('Alive', 'Lively Up Yourself'));
  });
  test('a live version is kept only when he has the song in his library', () => {
    assert.ok(!keepVersion({ name: 'Can We Hang On ? (Live)' }, new Set()));
    assert.ok(keepVersion({ name: 'Can We Hang On ? (Live)' }, new Set([titleKey('Can We Hang On ?')])));
    assert.ok(keepVersion({ name: 'Hang Me Up to Dry' }, new Set()));
  });
});

describe('draw', () => {
  test('follows the weights', () => {
    const r = rng(7), n = { a: 0, b: 0 };
    for (let i = 0; i < 4000; i++) n[draw(['a', 'b'], (x) => (x === 'a' ? 3 : 1), r)]++;
    assert.ok(Math.abs(n.a / 4000 - 0.75) < 0.03, `a drawn ${n.a / 4000}`);
  });
  test('nothing to draw when every weight is zero', () => {
    assert.equal(draw(['a'], () => 0, rng()), undefined);
  });
});

describe('assemble', () => {
  test('fills the length, starts with the requested song and never repeats a song', async () => {
    const seed = song('s0', 'Seed');
    const seedSongs = Array.from({ length: 30 }, (_, i) => song(`s${i}`, 'Seed', i));
    const other = Array.from({ length: 60 }, (_, i) => song(`o${i}`, 'Other', i));
    const q = await assemble([{ share: 0.2, groups: [group('Seed', 1, seedSongs)] }, { share: 0.8, groups: [group('Other', 1, other)] }],
      P, 50, rng(3), seed);
    assert.equal(q.length, 50);
    assert.equal(q[0].id, 's0');
    assert.equal(new Set(q.map((s) => s.id)).size, 50);
  });

  test('the requested artist takes about its share of the queue', async () => {
    let total = 0;
    for (let run = 1; run <= 20; run++) {
      const q = await assemble([
        { share: 0.2, groups: [group('Seed', 1, Array.from({ length: 200 }, (_, i) => song(`s${i}`, 'Seed', i)))] },
        { share: 0.8, groups: [group('Other', 1, Array.from({ length: 400 }, (_, i) => song(`o${i}`, 'Other', i)))] },
      ], P, 50, rng(run));
      total += q.filter((s) => s.artist === 'Seed').length;
    }
    const share = total / (20 * 50);
    assert.ok(Math.abs(share - 0.2) < 0.04, `seed share ${share}`);
  });

  test('every song carries the source that drew it, and the requested song says so', async () => {
    const q = await assemble([{ label: 'library', share: 1, groups: [group('X', 2, [song('a', 'X', 3)])] }], P, 2, rng(1), song('r', 'R'));
    assert.deepEqual(q[0].why, { source: 'requested' });
    assert.equal(q[1].why.source, 'library');
    assert.equal(q[1].why.artist_weight, 2);
    assert.equal(q[1].why.song_weight, +rankWeight(3, P).toFixed(3));
  });

  test('the same title on two albums counts as one song', async () => {
    const songs = [{ ...song('a', 'X'), name: 'Song (Remastered)' }, { ...song('b', 'X'), name: 'Song' }, song('c', 'X')];
    const q = await assemble([{ share: 1, groups: [group('X', 1, songs)] }], P, 3, rng(2));
    assert.equal(q.length, 2);
    assert.equal(titleKey('Song (Remastered)'), titleKey('Song'));
  });

  test('a source that runs dry hands its slots to the others', async () => {
    const q = await assemble([{ share: 0.5, groups: [group('Tiny', 1, [song('t', 'Tiny')])] },
      { share: 0.5, groups: [group('Big', 1, Array.from({ length: 40 }, (_, i) => song(`b${i}`, 'Big', i)))] }], P, 20, rng(5));
    assert.equal(q.length, 20);
    assert.equal(q.filter((s) => s.artist === 'Tiny').length, 1);
  });

  test('uniform draws ignore popularity', async () => {
    const songs = [song('top', 'X', 0), song('deep', 'X', 500)];
    let deep = 0;
    for (let run = 1; run <= 400; run++) {
      const q = await assemble([{ share: 1, uniform: true, groups: [group('X', 1, songs)] }], P, 1, rng(run * 13));
      if (q[0].id === 'deep') deep++;
    }
    assert.ok(Math.abs(deep / 400 - 0.5) < 0.08, `deep drawn ${deep / 400}`);
  });
});

describe('adding to a queue', () => {
  test('a song still to come in the queue playing is not drawn again', async () => {
    const songs = [song('1', 'A'), song('2', 'A'), song('3', 'A')];
    const q = await assemble([{ label: 'library', share: 1, groups: [group('A', 1, songs)] }], P, 3, rng(3), undefined, ['1', '3']);
    assert.deepEqual(q.map((s) => s.id), ['2']);
  });
});
