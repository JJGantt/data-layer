// The library copy's pre-build check: a stale Favorite Songs id and a failing Apple endpoint never stop a queue.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { favoritesPlaylist, _setFavId } from '../dist/musicLibrary.js';
import { refreshSafely } from '../dist/musicQueue.js';
import { storefront } from '../dist/appleMusic.js';

const fav = (id) => ({ id, attributes: { name: 'Favorite Songs', lastModifiedDate: '2026-12-01T00:00:00Z' } });

test('the storefront needs no request, so catalog calls work without his sign-in', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('storefront made a request'); };
  try { assert.equal(await storefront(), 'us'); } finally { globalThis.fetch = orig; }
});

describe('Favorite Songs playlist', () => {
  test('a remembered id that now answers 404 is found again by name', async () => {
    _setFavId('p.old');
    const calls = [];
    const call = async (_m, path) => {
      calls.push(path);
      if (path === '/v1/me/library/playlists/p.old') throw new Error('Apple Music GET /v1/me/library/playlists/p.old -> HTTP 404');
      if (path === '/v1/me/library/playlists') return { data: [{ id: 'p.x', attributes: { name: 'Other' } }, fav('p.new')] };
      throw new Error(`unexpected ${path}`);
    };
    assert.equal((await favoritesPlaylist(call)).id, 'p.new');
    // The new id is remembered: the next look is one call.
    calls.length = 0;
    const call2 = async (_m, path) => { calls.push(path); return { data: [fav('p.new')] }; };
    assert.equal((await favoritesPlaylist(call2)).id, 'p.new');
    assert.deepEqual(calls, ['/v1/me/library/playlists/p.new']);
  });

  test('a remembered id now naming another playlist is found again by name', async () => {
    _setFavId('p.old');
    const call = async (_m, path) => path === '/v1/me/library/playlists/p.old'
      ? { data: [{ id: 'p.old', attributes: { name: 'Renamed' } }] } : { data: [fav('p.new')] };
    assert.equal((await favoritesPlaylist(call)).id, 'p.new');
  });

  test('no Favorite Songs at all is an error', async () => {
    _setFavId(undefined);
    await assert.rejects(favoritesPlaylist(async () => ({ data: [] })), /no Favorite Songs/);
  });
});

describe('refresh before a build', () => {
  test('a failing refresh is reported and the build goes on from the copy', async () => {
    const errs = [], orig = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      const r = await refreshSafely(async () => { throw new Error('Apple Music GET /v1/me/library/recently-added -> HTTP 500'); });
      assert.equal(r, 'nothing new');
    } finally { console.error = orig; }
    assert.equal(errs.length, 1);
    assert.match(errs[0], /recently-added -> HTTP 500/);
  });

  test('a refresh that never answers does not hold the build', async () => {
    const warns = [], orig = console.warn;
    console.warn = (m) => warns.push(String(m));
    const t = Date.now();
    try { assert.equal(await refreshSafely(() => new Promise(() => {}), 50), 'nothing new'); }
    finally { console.warn = orig; }
    assert.ok(Date.now() - t < 1000);
    assert.equal(warns.length, 1);
  });

  test('a working refresh passes its answer through', async () => {
    assert.equal(await refreshSafely(async () => '3 newly added song(s)'), '3 newly added song(s)');
  });
});
