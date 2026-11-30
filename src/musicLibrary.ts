// His Apple Music library as the queue builder reads it (music_library, migration 00230). Reading the
// library from Apple takes ~136 calls and ~3 minutes, so the builder reads this copy instead; `sync`
// replaces it wholesale. `favorite` is membership of his Apple Music Favorite Songs and nothing else.
import { getClient } from './client.js';
import * as appleMusic from './appleMusic.js';

async function all(path: string): Promise<any[]> {
  let page = await appleMusic.call('GET', path, { limit: 100 });
  const out = [...(page.data || [])];
  while (page.next) {
    page = await appleMusic.call('GET', page.next);
    out.push(...(page.data || []));
  }
  return out;
}

const catalogId = (x: any): string | undefined => x.attributes?.playParams?.catalogId;

/** Copy the library into music_library. Answers with what it found; throws when Apple or the write fails. */
export async function sync(): Promise<string> {
  const started = new Date().toISOString();
  const songs = await all('/v1/me/library/songs');
  const playlists = await all('/v1/me/library/playlists');
  const fav = playlists.find((p) => p.attributes?.name === 'Favorite Songs');
  if (!fav) throw new Error('music library sync: no Favorite Songs playlist in the library');
  const favorites = new Set((await all(`/v1/me/library/playlists/${fav.id}/tracks`)).map(catalogId).filter(Boolean));

  const rows = new Map<string, Record<string, unknown>>();
  for (const s of songs) {
    const id = catalogId(s), a = s.attributes || {};
    if (!id || !a.name || !a.artistName) continue;   // an upload with no catalog id cannot play on a HomePod
    rows.set(id, { catalog_id: id, library_id: s.id, name: a.name, artist: a.artistName, album: a.albumName ?? null,
      added_at: a.dateAdded ?? null, favorite: favorites.has(id), synced_at: started });
  }
  const sb = getClient();
  const list = [...rows.values()];
  for (let i = 0; i < list.length; i += 500) {
    const { error } = await sb.from('music_library').upsert(list.slice(i, i + 500));
    if (error) throw new Error(`music library sync: ${error.message}`);
  }
  // Rows this sync did not touch are songs no longer in the library.
  const { error, count } = await sb.from('music_library').delete({ count: 'exact' }).lt('synced_at', started);
  if (error) throw new Error(`music library sync: ${error.message}`);
  const favCount = list.filter((r) => r.favorite).length;
  return `Synced ${list.length} songs (${favCount} favorites) from ${songs.length} in the library; removed ${count ?? 0} no longer there.`;
}
