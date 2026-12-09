// His Apple Music library as the queue builder reads it (music_library, migration 00230). Reading the
// library from Apple takes ~136 calls and several minutes, so the builder reads this copy. It is kept
// current three ways (README § The queue builder):
//   - songs the assistant adds or (un)favorites are written here the moment it does it (`noteAdded`,
//     `noteFavorite`);
//   - before every build, `refresh` asks Apple what was most recently added and whether Favorite Songs
//     changed, and copies only what is new (two calls when nothing is);
//   - weekly, `sync` re-reads everything, which is the only way a removed song is noticed
//     (bin/music-library-sync, run by the Pi's crontab with the Mac as fallback).
// `favorite` is membership of his Apple Music Favorite Songs and nothing else.
import { getClient } from './client.js';
import * as appleMusic from './appleMusic.js';

async function all(path: string, call: typeof appleMusic.call = appleMusic.call): Promise<any[]> {
  let page = await call('GET', path, { limit: 100 });
  const out = [...(page.data || [])];
  while (page.next) {
    page = await call('GET', page.next);
    out.push(...(page.data || []));
  }
  return out;
}

const catalogId = (x: any): string | undefined => x.attributes?.playParams?.catalogId;

async function state(): Promise<Record<string, any>> {
  const { data, error } = await getClient().from('music_sync_state').select('*').eq('id', 1).maybeSingle();
  if (error) throw new Error(`music_sync_state: ${error.message}`);
  return data || {};
}
async function setState(patch: Record<string, unknown>): Promise<void> {
  const { error } = await getClient().from('music_sync_state').upsert({ ...(await state()), id: 1, ...patch });
  if (error) throw new Error(`music_sync_state: ${error.message}`);
}

let favId: string | undefined;
/** The Favorite Songs playlist (its id found once per process, then read directly: one call). Apple can
 *  give the playlist a new id (the old one then answers 404), so any failure reading the remembered id
 *  falls back to finding it by name again. `call` is injectable for tests. */
export async function favoritesPlaylist(call: typeof appleMusic.call = appleMusic.call): Promise<any> {
  if (favId) {
    try {
      const r = await call('GET', `/v1/me/library/playlists/${favId}`);
      if (r.data?.[0]?.attributes?.name === 'Favorite Songs') return r.data[0];
    } catch { /* the remembered id is gone; found again by name below, which reports if it fails too */ }
    favId = undefined;
  }
  const fav = (await all('/v1/me/library/playlists', call)).find((p) => p.attributes?.name === 'Favorite Songs');
  if (!fav) throw new Error('music library: no Favorite Songs playlist in the library');
  favId = fav.id;
  return fav;
}
/** Test hook: set or clear the remembered Favorite Songs id. */
export function _setFavId(id: string | undefined): void { favId = id; }
const favoriteIds = async (favId: string) =>
  new Set((await all(`/v1/me/library/playlists/${favId}/tracks`)).map(catalogId).filter(Boolean) as string[]);

function rowOf(s: any, favorites: Set<string>, stamp: string): Record<string, unknown> | undefined {
  const id = catalogId(s), a = s.attributes || {};
  if (!id || !a.name || !a.artistName) return undefined;   // an upload with no catalog id cannot play on a HomePod
  return { catalog_id: id, library_id: s.id, name: a.name, artist: a.artistName, album: a.albumName ?? null,
    genre_names: Array.isArray(a.genreNames) ? a.genreNames : [], media_kind: a.mediaKind ?? null,
    added_at: a.dateAdded ?? null, favorite: favorites.has(id), synced_at: stamp };
}

async function upsert(rows: Record<string, unknown>[]): Promise<void> {
  const sb = getClient();
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from('music_library').upsert(rows.slice(i, i + 500));
    if (error) throw new Error(`music_library: ${error.message}`);
  }
}

/** Re-read the whole library into music_library. Answers with what it found; throws when Apple or the write fails. */
export async function sync(by: string): Promise<string> {
  const started = new Date().toISOString();
  const songs = await all('/v1/me/library/songs');
  const fav = await favoritesPlaylist();
  const favorites = await favoriteIds(fav.id);
  const rows = new Map<string, Record<string, unknown>>();
  for (const s of songs) { const r = rowOf(s, favorites, started); if (r) rows.set(r.catalog_id as string, r); }
  const list = [...rows.values()];
  await upsert(list);
  // Rows this sync did not touch are songs no longer in the library.
  const { error, count } = await getClient().from('music_library').delete({ count: 'exact' }).lt('synced_at', started);
  if (error) throw new Error(`music_library: ${error.message}`);
  await setState({ full_synced_at: started, full_synced_by: by, favorites_modified_at: fav.attributes?.lastModifiedDate ?? null });
  const favCount = list.filter((r) => r.favorite).length;
  return `Synced ${list.length} songs (${favCount} favorites) from ${songs.length} in the library; removed ${count ?? 0} no longer there.`;
}

/** When the last whole-library re-read finished, and on which machine. */
export async function lastFullSync(): Promise<{ at?: string; by?: string }> {
  const s = await state();
  return { at: s.full_synced_at ?? undefined, by: s.full_synced_by ?? undefined };
}

/** Fold in what changed since the last look: albums and songs added (newest first, stopping at the first
 *  one already folded in) and Favorite Songs when it has been modified. Answers with what changed. */
export async function refresh(): Promise<string> {
  const st = await state();
  const stamp = new Date().toISOString();
  // Each half stands alone: one Apple endpoint failing (recently-added answers 500 at times) is reported
  // and the other half is still folded in. The part that failed is caught up by the next build.
  const [recentR, favR] = await Promise.allSettled([
    appleMusic.call('GET', '/v1/me/library/recently-added', { limit: 25 }),
    favoritesPlaylist(),
  ]);
  // An occurrence, not an error: call() already reported the failed request, and a build goes on from the stored copy.
  for (const r of [recentR, favR]) if (r.status === 'rejected') console.warn(`[music-library] refresh: ${r.reason?.message || r.reason}`);
  const recent = recentR.status === 'fulfilled' ? recentR.value : { data: [] };
  const favHead = favR.status === 'fulfilled' ? favR.value : undefined;
  const since = st.recent_checked_at ? Date.parse(st.recent_checked_at) : 0;
  const albums = (recent.data || []).filter((x: any) => x.type === 'library-albums' && Date.parse(x.attributes?.dateAdded || '') > since);
  const changes: string[] = [];
  const favModified = favHead?.attributes?.lastModifiedDate;
  const favChanged = !!favModified && Date.parse(favModified) !== Date.parse(st.favorites_modified_at ?? '');
  // Without Favorite Songs, new songs go in unfavorited; the next refresh that reads it sets them right.
  const favorites = favHead && (favChanged || albums.length) ? await favoriteIds(favHead.id) : new Set<string>();
  if (albums.length) {
    const songs = (await Promise.all(albums.map((a: any) => all(`/v1/me/library/albums/${a.id}/tracks`)))).flat();
    const rows = songs.map((s) => rowOf(s, favorites, stamp)).filter(Boolean) as Record<string, unknown>[];
    await upsert(rows);
    changes.push(`${rows.length} newly added song(s)`);
  }
  if (favChanged) {
    // synced_at moves with every change, since the builder keeps the copy in memory until it does.
    const sb = getClient();
    const ids = [...favorites];
    const { error: e1 } = await sb.from('music_library').update({ favorite: false, synced_at: stamp }).eq('favorite', true);
    if (e1) throw new Error(`music_library: ${e1.message}`);
    for (let i = 0; i < ids.length; i += 300) {
      const { error } = await sb.from('music_library').update({ favorite: true, synced_at: stamp }).in('catalog_id', ids.slice(i, i + 300));
      if (error) throw new Error(`music_library: ${error.message}`);
    }
    changes.push(`favorites re-read (${ids.length})`);
  }
  const newest = (recent.data || []).map((x: any) => Date.parse(x.attributes?.dateAdded || '')).filter((n: number) => n > 0);
  await setState({
    recent_checked_at: newest.length ? new Date(Math.max(since, ...newest)).toISOString() : st.recent_checked_at ?? null,
    favorites_modified_at: favModified ?? st.favorites_modified_at ?? null,
  });
  return changes.join('; ') || 'nothing new';
}

/** Songs the assistant just added to his library, by catalog id (an album as its tracks). */
export async function noteAdded(songIds: string[], albumIds: string[]): Promise<void> {
  const ids = [...songIds];
  for (const a of albumIds) ids.push(...(await appleMusic.trackIds('album', a)).ids);
  if (!ids.length) return;
  const stamp = new Date().toISOString();
  const info = await appleMusic.songInfo(ids);
  const { data, error } = await getClient().from('music_library').select('catalog_id,library_id,added_at,favorite').in('catalog_id', ids);
  if (error) throw new Error(`music_library: ${error.message}`);
  const had = new Map((data || []).map((r: any) => [r.catalog_id, r]));
  await upsert(info.filter((s) => s.name && s.artist).map((s) => ({ catalog_id: s.id, library_id: had.get(s.id)?.library_id ?? null,
    name: s.name, artist: s.artist, album: s.album ?? null, added_at: had.get(s.id)?.added_at ?? stamp,
    genre_names: s.genre_names ?? [], media_kind: s.media_kind ?? null,
    favorite: had.get(s.id)?.favorite ?? false, synced_at: stamp })));
}

/** Songs the assistant just favorited (or unfavorited). A favorite not yet in the copy is added, as
 *  Apple adds a favorited song to the library. */
export async function noteFavorite(songIds: string[], favorite: boolean): Promise<void> {
  if (!songIds.length) return;
  if (favorite) await noteAdded(songIds.filter(Boolean), []);
  // synced_at moves too: the builder keeps the copy in memory until the newest synced_at changes.
  const { error } = await getClient().from('music_library').update({ favorite, synced_at: new Date().toISOString() }).in('catalog_id', songIds);
  if (error) throw new Error(`music_library: ${error.message}`);
}
