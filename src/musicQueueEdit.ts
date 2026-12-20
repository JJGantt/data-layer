// Editing the queue on the HomePods (README § Editing the queue): jump to a song further down, take a song
// out, favorite one. The hub's music pane asks for these as `home_requests` kind `music_queue`, answered on
// the machine at home because jumping and removing the playing song are HomePod commands.
//
// The queue is the newest music_plays row; where it has got to is the newest music_listens row since that
// play began whose song is in it (`position`). A removed song is a skip, counted when it is removed; the
// HomePod listener moves past it when it comes up (homepods/listener.py, `removed`).
import { getClient } from './client.js';
import * as homepods from './homepods.js';
import * as appleMusic from './appleMusic.js';

export const OPS = ['jump', 'remove', 'favorite'] as const;
export type Op = typeof OPS[number];

// A song the HomePod started before the play row was written (homepods.ts logs the play once playback has
// begun) still belongs to that queue.
export const LISTEN_LEAD_MS = 60_000;

type Song = { id: string; name?: string; artist?: string; album?: string; why?: Record<string, unknown> };
type Play = { id: number; played_at: string; speakers: string[]; source: string; source_id: string | null; shuffle: boolean; songs: Song[]; removed: string[] };
type Listen = { catalog_id: string | null; started_at: string; ended_at: string | null };

/** The index of the song the queue has reached: the newest listen since the play began whose song is in
 *  it, searched from the end so a song queued twice resolves to its later place. -1 before any has. */
export function position(play: Pick<Play, 'played_at' | 'songs'>, listens: Listen[]): number {
  const from = Date.parse(play.played_at) - LISTEN_LEAD_MS;
  const newest = [...listens].filter((l) => Date.parse(l.started_at) >= from && l.catalog_id)
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  for (const l of newest) {
    const ids = play.songs.map((s) => s.id);
    const i = ids.lastIndexOf(String(l.catalog_id));
    if (i >= 0) return i;
  }
  return -1;
}

/** The queue a jump to `index` leaves: that song and everything after it, without the removed ones. */
export function jumpQueue(play: Pick<Play, 'songs' | 'removed'>, index: number): Song[] {
  const removed = new Set(play.removed || []);
  return play.songs.slice(index).filter((s, i) => i === 0 || !removed.has(s.id));
}

/** The play's songs once `added` went in `next` (straight after the song at `at`) or at the `end`, as the
 *  HomePod's own queue now has them. */
export function addedQueue(songs: Song[], at: number, added: Song[], where: 'next' | 'end'): Song[] {
  // Songs already recorded there are an add retried after one whose answer was lost: nothing to splice.
  const ids = (l: Song[]) => l.map((s) => s.id).join(',');
  const there = where === 'end' ? songs.slice(-added.length) : songs.slice(at + 1, at + 1 + added.length);
  if (added.length && ids(there) === ids(added)) return songs;
  if (where === 'end') return [...songs, ...added];
  return [...songs.slice(0, at + 1), ...added, ...songs.slice(at + 1)];
}

/** Record songs added to the queue playing (homepods `add`) on its play row, so the music pane and the
 *  edits see them. A queue the assistant did not start (Siri, his phone) has no row, and is left so. */
export async function noteAdded(added: Song[], where: 'next' | 'end'): Promise<void> {
  const { play, at } = await current();
  if (at < 0) {
    console.log('[music_queue] songs were added to a queue with no play row of its own; not recorded');
    return;
  }
  const { error } = await getClient().from('music_plays').update({ songs: addedQueue(play.songs, at, added, where) }).eq('id', play.id);
  if (error) throw new Error(`music_plays: ${error.message}`);
}

/** The catalog ids of the queue playing, from the song it has reached on: what an addition should not repeat. */
export async function upcoming(): Promise<string[]> {
  try {
    const { play, at } = await current();
    return at < 0 ? [] : play.songs.slice(at).map((s) => s.id);
  } catch { return []; }   // nothing has been queued
}

async function current(): Promise<{ play: Play; at: number }> {
  const sb = getClient();
  const { data: plays, error } = await sb.from('music_plays').select('*').order('played_at', { ascending: false }).limit(1);
  if (error) throw new Error(`music_plays: ${error.message}`);
  const play = plays?.[0] as Play | undefined;
  if (!play) throw new Error('nothing has been queued');
  const { data: listens, error: e2 } = await sb.from('music_listens').select('catalog_id,started_at,ended_at')
    .gte('started_at', new Date(Date.parse(play.played_at) - LISTEN_LEAD_MS).toISOString())
    .order('started_at', { ascending: false }).limit(200);
  if (e2) throw new Error(`music_listens: ${e2.message}`);
  return { play, at: position(play, (listens || []) as Listen[]) };
}

/** The song the caller saw at `index` in play `play` must still be there: the pane can be a song behind. */
function check(play: Play, a: Record<string, any>): number {
  const index = Number(a.index);
  if (Number(a.play) !== play.id) throw new Error('the queue has changed since it was shown');
  if (!Number.isInteger(index) || play.songs[index]?.id !== String(a.song)) throw new Error('that song is not at that place in the queue');
  return index;
}

/** The answering side, on the machine at home. */
export async function local(op: Op, a: Record<string, any>): Promise<string> {
  if (op === 'favorite') {
    const song = String(a.song || '');
    if (!/^\d+$/.test(song)) throw new Error('favorite needs `song`, a catalog id');
    return appleMusic.run(a.on === false ? 'unfavorite' : 'favorite', { song_ids: [song] });
  }
  const { play, at } = await current();
  const index = check(play, a);
  const song = play.songs[index];
  const label = `${song.artist ?? '?'} — ${song.name ?? song.id}`;

  if (op === 'remove') {
    if (index === at) {
      // The playing song: skipping it is the removal, and the listener counts it as the skip it is.
      return `Skipped ${label}.\n${await homepods.local({ op: 'next', speakers: play.speakers })}`;
    }
    if (index < at) throw new Error('that song has already played');
    if ((play.removed || []).includes(song.id)) return `${label} was already removed.`;
    const sb = getClient();
    const { error } = await sb.from('music_plays').update({ removed: [...(play.removed || []), song.id] }).eq('id', play.id);
    if (error) throw new Error(`music_plays: ${error.message}`);
    const { data: skips, error: e2 } = await sb.rpc('music_skip', { song: song.id });
    if (e2) throw new Error(`music_skip: ${e2.message}`);
    return `Removed ${label} (${skips} skip${skips === 1 ? '' : 's'}).`;
  }

  // jump: the new queue goes on as a play of its own, written FIRST so the listener sees the song that was
  // playing end as `replaced` rather than as a skip.
  if (index === at) return `${label} is already playing.`;
  const songs = jumpQueue(play, index);
  const sb = getClient();
  const { data: row, error } = await sb.from('music_plays').insert({ speakers: play.speakers, source: play.source,
    source_id: play.source_id, shuffle: false, songs }).select('id').single();
  if (error) throw new Error(`music_plays: ${error.message}`);
  try {
    return `Jumped to ${label}.\n${await homepods.local({ op: 'play', speakers: play.speakers, song_ids: songs.map((s) => s.id) })}`;
  } catch (e) {
    const { error: e2 } = await sb.from('music_plays').delete().eq('id', row.id);
    if (e2) console.error(`[music_queue] the jump failed and its play row ${row.id} could not be removed: ${e2.message}`);
    throw e;
  }
}
