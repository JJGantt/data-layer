// The queue builder (docs/MUSIC-PICKING.md): turns the shape of a music request into a queue of
// catalog song ids by weighted random draws made here, in code, never by the model "choosing at
// random". Weights: an artist's representation in his library, his Apple Music favorites, Last.fm
// similarity to what he asked for, Apple's popularity order within an artist (a moderate boost, never a
// ban), and skips (a penalty that builds up). Nothing is penalised for having been played. Every knob
// is a row in music_settings, read on each build.
import { getClient } from './client.js';
import * as appleMusic from './appleMusic.js';
import * as lastfm from './lastfm.js';
import * as homepods from './homepods.js';
import * as musicQueueEdit from './musicQueueEdit.js';
import * as musicLibrary from './musicLibrary.js';
import { ValidationError } from './helpers.js';

export const MODES = ['song', 'artist', 'artist_similar', 'library', 'discover', 'mix', 'random'] as const;
export type Mode = typeof MODES[number];

export interface Params {
  length: number;
  artist_share: number;          // song mode: share of the queue from the requested song's artist
  artist_similar_share: number;  // artist_similar mode: share from the requested artist
  library_share: number;         // of the rest: share from his library (the remainder is music he does not have)
  rank_scale: number;            // popularity weight = (1 + rank / rank_scale) ^ -rank_exponent
  rank_exponent: number;
  favorite_multiplier: number;
  skip_scale: number;            // skip factor = exp(-(skips / skip_scale)^2)
  similarity_floor: number;      // similarity given to a library artist Last.fm does not list as similar
  discover_seed_artists: number; // mix / discover: how many of his artists the "like his music" pool is built from
}
const DEFAULTS: Params = { length: 50, artist_share: 0.2, artist_similar_share: 0.5, library_share: 0.7, rank_scale: 10,
  rank_exponent: 0.7, favorite_multiplier: 2, skip_scale: 5, similarity_floor: 0, discover_seed_artists: 40 };

export interface Song { id: string; name: string; artist: string; rank: number; favorite: boolean; skips: number; why?: Why }
/** Why a song is in a queue, kept on the play log (music_plays.songs) so a queue can be audited: which
 *  source drew it, the artist's weight in that source, and the song's own weight. */
export interface Why { source: string; artist_weight?: number; song_weight?: number }
/** One artist the draw can land on: its weight, and its songs, loaded only once it is drawn. */
export interface Group { artist: string; weight: number; load: () => Promise<Song[]> }
export interface Source { label: string; share: number; groups: Group[]; uniform?: boolean }

// ---- weights (pure) ----

export const rankWeight = (rank: number, p: Params) => Math.pow(1 + rank / p.rank_scale, -p.rank_exponent);
export const skipFactor = (skips: number, p: Params) => Math.exp(-((skips / p.skip_scale) ** 2));
export const songWeight = (s: Song, p: Params) =>
  rankWeight(s.rank, p) * (s.favorite ? p.favorite_multiplier : 1) * skipFactor(s.skips, p);
/** How much of an artist is in his library: favorites count `favorite_multiplier` times, then square-rooted
 *  so an artist with 200 songs is a few times as likely as one with 10, not twenty. */
export const representation = (count: number, favorites: number, p: Params) =>
  Math.sqrt(count + (p.favorite_multiplier - 1) * favorites);

export function draw<T>(items: T[], weight: (t: T) => number, rand: () => number): T | undefined {
  let total = 0;
  for (const it of items) total += Math.max(0, weight(it));
  if (!(total > 0)) return undefined;
  let x = rand() * total;
  for (const it of items) { x -= Math.max(0, weight(it)); if (x < 0) return it; }
  return items[items.length - 1];
}

const key = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[’']/g, "'").trim();
/** A song's identity across album versions: its title without bracketed suffixes ("(Remastered)"). */
/** A live recording, by its title ("Song (Live)", "Song - Live at …") or its album ("Audience (Live)",
 *  "Live at Leeds"). */
export const isLive = (name: string, album = '') =>
  /[([]\s*live\b|\s-\s*live\b|\blive\s+(at|in|from|on)\b/i.test(name) || /[([]\s*live\b|^live\b|\blive\s+(at|in|from|on)\b/i.test(album);
/** He wants a live version only of a song he already knows: kept when a song of that title by that artist
 *  is in his library, dropped otherwise. */
export const keepVersion = (s: { name: string; album?: string }, libraryTitles: Set<string>) =>
  !isLive(s.name, s.album) || libraryTitles.has(titleKey(s.name));
export const titleKey = (s: string) => key(s).replace(/\s*[([].*?[)\]]\s*/g, ' ').replace(/\s+-\s+.*$/, '').replace(/\s+/g, ' ').trim();

/** Fill `length` slots: each slot picks a source by share, an artist in it by weight, then a song of that
 *  artist by weight. A song already in the queue is drawn again; a source that runs dry drops out. */
export async function assemble(sources: Source[], p: Params, length: number, rand: () => number, first?: Song, exclude: string[] = []): Promise<Song[]> {
  const queue: Song[] = first ? [{ ...first, why: { source: 'requested' } }] : [];
  const seen = new Set([...exclude, ...queue.flatMap((s) => [s.id, `${key(s.artist)}|${titleKey(s.name)}`])]);
  const loaded = new Map<Group, Promise<Song[]>>();
  const songsOf = (g: Group) => { if (!loaded.has(g)) loaded.set(g, g.load()); return loaded.get(g)!; };
  const live = sources.map((s) => ({ ...s, groups: [...s.groups] })).filter((s) => s.groups.length && s.share > 0);
  // Rounds: draw an artist for every open slot, load the drawn artists' songs together (a cold artist
  // costs a few API calls, so one at a time would take a second per artist), then draw each slot's song.
  for (let round = 0; queue.length < length && live.length && round < 20; round++) {
    const picks: { src: typeof live[number]; g: Group }[] = [];
    for (let i = queue.length; i < length && live.length; i++) {
      const src = draw(live, (s) => s.share, rand)!;
      const g = draw(src.groups, (x) => x.weight, rand);
      if (g) picks.push({ src, g }); else live.splice(live.indexOf(src), 1);
    }
    await Promise.all(picks.map(({ g }) => songsOf(g)));
    for (const { src, g } of picks) {
      if (!src.groups.includes(g)) continue;   // emptied earlier in this round
      const fresh = (await songsOf(g)).filter((s) => !seen.has(s.id) && !seen.has(`${key(s.artist)}|${titleKey(s.name)}`));
      const s = draw(fresh, (x) => (src.uniform ? 1 : songWeight(x, p)), rand);
      if (!s) {   // this artist has nothing left to give
        src.groups.splice(src.groups.indexOf(g), 1);
        if (!src.groups.length && live.includes(src)) live.splice(live.indexOf(src), 1);
        continue;
      }
      queue.push({ ...s, why: { source: src.label, artist_weight: +g.weight.toFixed(3),
        song_weight: +(src.uniform ? 1 : songWeight(s, p)).toFixed(3) } });
      seen.add(s.id).add(`${key(s.artist)}|${titleKey(s.name)}`);
    }
  }
  return queue.slice(0, length);
}

// ---- data ----

const STALE_MS = 30 * 24 * 3600e3;

export async function params(): Promise<Params> {
  const { data, error } = await getClient().from('music_settings').select('params').eq('id', 1).maybeSingle();
  if (error) throw new Error(`music_settings: ${error.message}`);
  return { ...DEFAULTS, ...(data?.params || {}) };
}

interface LibRow { catalog_id: string; name: string; artist: string; favorite: boolean; genre_names?: string[]; media_kind?: string }
/** Exclude spoken-word library entries and catalog results before any mode can draw them. */
export function isNonMusic(item: { name?: string; album?: string; genre_names?: string[]; media_kind?: string }): boolean {
  const labels = [...(item.genre_names || []), item.media_kind || ''].map((s) => s.toLowerCase());
  return labels.some((s) => /audiobook|spoken\s*word|books\s*(?:&|and)\s*spoken|podcast|audio\s*book/.test(s))
    || /\b(audiobook|unabridged|abridged)\b/i.test(`${item.name || ''} ${item.album || ''}`);
}
let libCache: { stamp: string; rows: LibRow[] } | null = null;
/** The library copy, held in memory between builds and re-read when a sync has stamped it since. */
async function libraryRows(): Promise<LibRow[]> {
  const sb = getClient();
  const { data: last, error: e } = await sb.from('music_library').select('synced_at').order('synced_at', { ascending: false }).limit(1);
  if (e) throw new Error(`music_library: ${e.message}`);
  const stamp = last?.[0]?.synced_at;
  if (!stamp) throw new Error('music_library is empty: run the library sync (musicLibrary.sync) first');
  if (libCache && libCache.stamp === stamp) return libCache.rows;
  const out: LibRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('music_library').select('catalog_id,name,artist,favorite,genre_names,media_kind').range(from, from + 999);
    if (error) throw new Error(`music_library: ${error.message}`);
    out.push(...(data as LibRow[]));
    if (!data || data.length < 1000) break;
  }
  libCache = { stamp, rows: out };
  return out;
}

/** Fetch the popularity order of every artist in his library that has none or a stale one, a few at a
 *  time, so a build never waits on a cold artist. Answers with how many it fetched. */
export async function warm(concurrency = 6): Promise<string> {
  const names = [...new Map((await libraryRows()).map((r) => [key(r.artist), r.artist])).values()];
  const { data, error } = await getClient().from('music_artists').select('key,ranking_at');
  if (error) throw new Error(`music_artists: ${error.message}`);
  const fresh = new Set((data || []).filter((r: any) => r.ranking_at && Date.now() - Date.parse(r.ranking_at) < STALE_MS).map((r: any) => r.key));
  const todo = names.filter((n) => !fresh.has(key(n)));
  let i = 0, missing = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < todo.length) { const n = todo[i++]; if (!(await ranking(n)).length) missing++; }
  }));
  return `Fetched the popularity order of ${todo.length} artists (${missing} have no exact-name match in the Apple catalog); ${names.length - todo.length} were already current.`;
}

async function skipCounts(): Promise<Map<string, number>> {
  const { data, error } = await getClient().from('music_skips').select('catalog_id,skips').gt('skips', 0);
  if (error) throw new Error(`music_skips: ${error.message}`);
  return new Map((data || []).map((r: any) => [r.catalog_id, r.skips]));
}

async function artistRow(name: string): Promise<any> {
  const { data, error } = await getClient().from('music_artists').select('*').eq('key', key(name)).maybeSingle();
  if (error) throw new Error(`music_artists: ${error.message}`);
  return data;
}
async function saveArtist(row: Record<string, unknown>): Promise<void> {
  const { error } = await getClient().from('music_artists').upsert(row);
  if (error) throw new Error(`music_artists: ${error.message}`);
}

/** The Apple catalog artist with exactly this name (case and accents aside), or undefined. */
async function appleArtistId(name: string): Promise<string | undefined> {
  const sf = await appleMusic.storefront();
  const r = await appleMusic.call('GET', `/v1/catalog/${sf}/search`, { term: name, types: 'artists', limit: 10 });
  return (r.results?.artists?.data || []).find((a: any) => key(a.attributes?.name || '') === key(name))?.id;
}

/** An artist's songs in Apple's popularity order, one entry per title, cached for 30 days. [] when Apple
 *  has no artist by that exact name. */
export async function ranking(name: string, appleId?: string): Promise<{ id: string; name: string; album?: string; genre_names?: string[]; media_kind?: string }[]> {
  const row = await artistRow(name);
  if (row?.ranking && row.ranking_at && Date.now() - Date.parse(row.ranking_at) < STALE_MS
      && (!row.ranking.length || row.ranking.every((s: any) => Array.isArray(s.genre_names)))) return row.ranking;
  // A credit naming several artists ("Danger Mouse & Sparklehorse") is no catalog artist of its own: its
  // songs are ranked within the first artist named, when no artist has the whole credit as its name.
  const primary = name.split(/\s*(?:,|&|\band\b|\bfeaturing\b|\bfeat\.?|\bwith\b)\s*/i)[0].trim();
  const id = appleId || row?.apple_id || await appleArtistId(name) || (primary && primary !== name ? await appleArtistId(primary) : undefined);
  let list: { id: string; name: string; album?: string; genre_names?: string[]; media_kind?: string }[] = [];
  if (id) {
    const sf = await appleMusic.storefront();
    let page = await appleMusic.call('GET', `/v1/catalog/${sf}/artists/${id}/view/top-songs`, { limit: 100 });
    const titles = new Set<string>();
    for (;;) {
      for (const s of page.data || []) {
        const t = titleKey(s.attributes?.name || '');
        if (s.attributes?.playParams && !isNonMusic({ name: s.attributes.name, album: s.attributes.albumName,
          genre_names: s.attributes.genreNames, media_kind: s.attributes.mediaKind }) && !titles.has(t)) {
          titles.add(t); list.push({ id: String(s.id), name: s.attributes.name, album: s.attributes.albumName,
            genre_names: s.attributes.genreNames || [], media_kind: s.attributes.mediaKind });
        }
      }
      if (!page.next) break;
      page = await appleMusic.call('GET', page.next);
    }
  }
  await saveArtist({ key: key(name), name, apple_id: id ?? null, ranking: list, ranking_at: new Date().toISOString(),
    similar_artists: row?.similar_artists ?? null, similar_at: row?.similar_at ?? null });
  return list;
}

/** Apple's similar artists for this one, most similar first. Apple gives no score, so `match` falls
 *  evenly with the place in its order, from 1 down to 1/n. [] when Apple has no artist by this name. */
async function appleSimilar(name: string, appleId?: string): Promise<{ name: string; match: number }[]> {
  const id = appleId || await appleArtistId(name);
  if (!id) return [];
  const sf = await appleMusic.storefront();
  let page = await appleMusic.call('GET', `/v1/catalog/${sf}/artists/${id}/view/similar-artists`, { limit: 30 });
  const names: string[] = [];
  for (;;) {
    for (const a of page.data || []) if (a.attributes?.name) names.push(String(a.attributes.name));
    if (!page.next) break;
    page = await appleMusic.call('GET', page.next);
  }
  return names.map((n, i) => ({ name: n, match: (names.length - i) / names.length }));
}

/** Artists like this one, cached for 30 days: Last.fm's list, or Apple's when Last.fm refuses. */
export async function similar(name: string): Promise<{ name: string; match: number }[]> {
  const row = await artistRow(name);
  if (row?.similar_artists && row.similar_at && Date.now() - Date.parse(row.similar_at) < STALE_MS) return row.similar_artists;
  let list: { name: string; match: number }[];
  try { list = await lastfm.similarArtists(name); }
  catch (e: any) {
    // Last.fm's refusal is already reported by lastfm.ts (as an occurrence when it is the Pro paywall).
    list = await appleSimilar(name, row?.apple_id ?? undefined);
  }
  await saveArtist({ key: key(name), name, apple_id: row?.apple_id ?? null, ranking: row?.ranking ?? null,
    ranking_at: row?.ranking_at ?? null, similar_artists: list, similar_at: new Date().toISOString() });
  return list;
}

export interface Request { mode: Mode; song_id?: string; artist_id?: string; length?: number; exclude?: string[] }

/** The pre-build refresh, never fatal and never waited on past `waitMs` (it normally takes about a second;
 *  a refused Apple sign-in retries for a minute): the build goes on from the copy as it stands, which is at
 *  most a few added songs behind. A slow refresh still finishes behind the build, for the next one. */
export async function refreshSafely(refresh: () => Promise<string>, waitMs = 6000): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<string>((resolve) => { timer = setTimeout(() => {
    console.warn('[music-queue] library refresh too slow, building from the copy as it is');
    resolve('nothing new');
  }, waitMs); });
  const run = (async () => {
    try { return await refresh(); } catch (e: any) {
      console.error(`[music-queue] library refresh failed, building from the copy as it is: ${e?.message || e}`);
      return 'nothing new';
    }
  })();
  try { return await Promise.race([run, slow]); } finally { clearTimeout(timer); }
}

/** Build a queue for a request. `rand` is injectable for tests. */
export async function build(req: Request, rand: () => number = Math.random): Promise<{ songs: Song[]; note: string }> {
  if (!MODES.includes(req.mode)) throw new ValidationError(`unknown mode ${req.mode}; one of ${MODES.join(', ')}`);
  const p = await params();
  const length = Math.max(1, Math.round(req.length || p.length));
  // Fold in anything added or favorited since the last look, alongside reading the copy; the copy is read
  // again only when that found something.
  const [changed, firstRead, skips] = await Promise.all([refreshSafely(musicLibrary.refresh), libraryRows(), skipCounts()]);
  const lib = (changed === 'nothing new' ? firstRead : await libraryRows()).filter((r) => !isNonMusic(r));

  // His library by artist.
  const byArtist = new Map<string, { name: string; rows: LibRow[]; favorites: number }>();
  for (const r of lib) {
    const k = key(r.artist);
    const a = byArtist.get(k) || { name: r.artist, rows: [], favorites: 0 };
    a.rows.push(r); if (r.favorite) a.favorites++;
    byArtist.set(k, a);
  }
  const favIds = new Set(lib.filter((r) => r.favorite).map((r) => r.catalog_id));
  const toSong = (id: string, name: string, artist: string, rank: number): Song =>
    ({ id, name, artist, rank, favorite: favIds.has(id), skips: skips.get(id) || 0 });

  /** His library songs of an artist, each ranked by its title's place in the artist's popularity order;
   *  a title the order does not have ranks last. */
  const libraryGroup = (k: string, weight: number): Group => {
    const a = byArtist.get(k)!;
    return { artist: a.name, weight, load: async () => {
      const order = await ranking(a.name);
      const at = new Map(order.map((s, i) => [titleKey(s.name), i]));
      return a.rows.map((r) => toSong(r.catalog_id, r.name, r.artist, at.get(titleKey(r.name)) ?? order.length));
    } };
  };
  /** An artist's whole catalog in popularity order, plus any of his library songs of theirs it lacks. */
  const catalogGroup = (name: string, weight: number, appleId?: string): Group => ({ artist: name, weight, load: async () => {
    const order = await ranking(name, appleId);
    const mine = new Set((byArtist.get(key(name))?.rows || []).map((r) => titleKey(r.name)));
    // Ranks stay the catalog's own; a live version of a song he does not have is left out of the draw.
    const songs = order.map((s, i) => [s, i] as const).filter(([s]) => keepVersion(s, mine)).map(([s, i]) => toSong(s.id, s.name, name, i));
    const have = new Set(order.map((s) => titleKey(s.name)));
    for (const r of byArtist.get(key(name))?.rows || []) if (!have.has(titleKey(r.name))) songs.push(toSong(r.catalog_id, r.name, r.artist, order.length));
    return songs;
  } });
  const libraryWeight = (k: string) => { const a = byArtist.get(k)!; return representation(a.rows.length, a.favorites, p); };
  const wholeLibrary = (): Group[] => [...byArtist.keys()].map((k) => libraryGroup(k, libraryWeight(k)));
  /** Library artists like `seed` and artists like it he does not have, from `similar`. */
  const likeSeed = async (seed: string): Promise<{ lib: Group[]; out: Group[] }> => {
    const sims = await similar(seed);
    const match = new Map(sims.map((s) => [key(s.name), s.match]));
    const lib = [...byArtist.keys()].filter((k) => k !== key(seed))
      .map((k) => libraryGroup(k, libraryWeight(k) * Math.max(match.get(k) ?? 0, p.similarity_floor)))
      .filter((g) => g.weight > 0);
    const out = sims.filter((s) => !byArtist.has(key(s.name)) && s.match > 0).map((s) => catalogGroup(s.name, s.match));
    return { lib, out };
  };
  /** Artists he does not have that are like many of his: each one's score sums its similarity to his top
   *  artists, each of those counted by how much of them is in his library. */
  const likeLibrary = async (): Promise<Group[]> => {
    const top = [...byArtist.keys()].sort((a, b) => libraryWeight(b) - libraryWeight(a)).slice(0, p.discover_seed_artists);
    const lists = await Promise.all(top.map(async (k) => ({ w: libraryWeight(k), sims: await similar(byArtist.get(k)!.name) })));
    const score = new Map<string, { name: string; s: number }>();
    for (const { w, sims } of lists) for (const s of sims) {
      if (byArtist.has(key(s.name))) continue;
      const e = score.get(key(s.name)) || { name: s.name, s: 0 };
      e.s += s.match * w; score.set(key(s.name), e);
    }
    return [...score.values()].map((e) => catalogGroup(e.name, e.s));
  };

  const ls = p.library_share;
  let sources: Source[] = [], first: Song | undefined, note = '';
  if (req.mode === 'song') {
    if (!req.song_id) throw new ValidationError('mode song needs song_id, a catalog song id from apple_music');
    const sf = await appleMusic.storefront();
    const s = (await appleMusic.call('GET', `/v1/catalog/${sf}/songs/${encodeURIComponent(req.song_id)}`, { include: 'artists' })).data?.[0];
    if (!s) throw new ValidationError(`no catalog song ${req.song_id}`);
    const artist = s.attributes.artistName as string;
    const appleId = s.relationships?.artists?.data?.[0]?.id;
    first = toSong(String(s.id), s.attributes.name, artist, 0);
    const like = await likeSeed(artist);
    const a = p.artist_share;
    sources = [{ label: 'requested artist', share: a, groups: [catalogGroup(artist, 1, appleId)] },
      { label: 'library, similar', share: (1 - a) * ls, groups: like.lib }, { label: 'not in library, similar', share: (1 - a) * (1 - ls), groups: like.out }];
    note = `around "${s.attributes.name}" by ${artist}`;
  } else if (req.mode === 'artist' || req.mode === 'artist_similar') {
    if (!req.artist_id) throw new ValidationError(`mode ${req.mode} needs artist_id, a catalog artist id from apple_music search`);
    const sf = await appleMusic.storefront();
    const a = (await appleMusic.call('GET', `/v1/catalog/${sf}/artists/${encodeURIComponent(req.artist_id)}`)).data?.[0];
    if (!a) throw new ValidationError(`no catalog artist ${req.artist_id}`);
    const name = a.attributes.name as string;
    sources = [{ label: 'requested artist', share: req.mode === 'artist' ? 1 : p.artist_similar_share, groups: [catalogGroup(name, 1, String(a.id))] }];
    if (req.mode === 'artist_similar') {
      const like = await likeSeed(name), rest = 1 - p.artist_similar_share;
      sources.push({ label: 'library, similar', share: rest * ls, groups: like.lib }, { label: 'not in library, similar', share: rest * (1 - ls), groups: like.out });
    }
    note = req.mode === 'artist' ? `all ${name}` : `${name} and artists like them`;
  } else if (req.mode === 'library') {
    sources = [{ label: 'library', share: 1, groups: wholeLibrary() }];
    note = 'from his library';
  } else if (req.mode === 'discover') {
    sources = [{ label: 'not in library, like his', share: 1, groups: await likeLibrary() }];
    note = 'artists like his, not in his library';
  } else if (req.mode === 'mix') {
    sources = [{ label: 'library', share: ls, groups: wholeLibrary() }, { label: 'not in library, like his', share: 1 - ls, groups: await likeLibrary() }];
    note = 'his library mixed with artists like his';
  } else {
    sources = [{ label: 'random', share: 1, uniform: true, groups: lib.map((r) => ({ artist: r.artist, weight: 1,
      load: async () => [toSong(r.catalog_id, r.name, r.artist, 0)] })) }];
    note = 'random from his library, unweighted';
  }
  const songs = await assemble(sources, p, length, rand, first, req.exclude);
  return { songs, note };
}

// How many songs an addition to the queue playing draws when no length is asked for.
export const ADD_LENGTH = 15;

/** Build a queue and play it on the HomePods (`play_music`); `dry_run` builds without playing. With `add`
 *  ('next' or 'end') the songs go into the queue already playing instead of replacing it, drawn without
 *  anything still to come in it; when nothing is queued they are played as a new queue. Answers with the
 *  queue and what the speakers report. */
export async function play(a: Record<string, any>): Promise<string> {
  const t = Date.now();
  const add = a.add === 'next' || a.add === 'end' ? a.add as 'next' | 'end' : null;
  // The starting volume goes into the play itself, which sets it before the queue starts, never in a
  // `volume` call after it: the music would be heard at the old level first.
  const vol = { level: a.level, value: a.value };
  const req = { mode: a.mode, song_id: a.song_id, artist_id: a.artist_id };
  const why = (songs: Song[]) => songs.map((s) => ({ mode: a.mode, ...s.why, rank: s.rank, favorite: s.favorite, skips: s.skips }));
  const listed = (songs: Song[]) => songs.map((s, i) => `${i + 1}. ${s.artist} — ${s.name}`).join('\n');
  if (add || a.dry_run) {
    const exclude = add ? await musicQueueEdit.upcoming() : [];
    const { songs, note } = await build({ ...req, length: a.length || (add ? ADD_LENGTH : undefined), exclude });
    if (!songs.length) throw new Error(`the ${a.mode} queue came out empty`);
    const head = `Queue (${songs.length} songs, ${note}), built in ${((Date.now() - t) / 1000).toFixed(1)}s:\n${listed(songs)}`;
    if (a.dry_run) return head;
    // A volume asked for with an addition is set first: the music playing goes on at that level.
    if (a.level != null || a.value != null) await homepods.homepods('volume', { speakers: a.speakers, ...vol });
    const state = await homepods.homepods('add', { song_ids: songs.map((s) => s.id), speakers: a.speakers, where: add, why: why(songs) });
    if (!state.startsWith(homepods.NOTHING_QUEUED)) return `${state}\n\n${head.replace(/^Queue/, `Added ${add === 'next' ? 'to play next' : 'to the end'}`)}`;
    const played = await homepods.homepods('play', { song_ids: songs.map((s) => s.id), speakers: a.speakers, ...vol, why: why(songs) });
    return `${played}\n\n${head}`;
  }
  // Not "fast first song" (one song, then the rest inserted behind it): after an InsertIntoPlaybackQueue
  // the HomePod accepts every later SetPlaybackQueue and starts none of them until it is restarted.
  const { songs, note } = await build({ ...req, length: a.length });
  if (!songs.length) throw new Error(`the ${a.mode} queue came out empty`);
  const state = await homepods.homepods('play', { song_ids: songs.map((s) => s.id), speakers: a.speakers, ...vol, why: why(songs) });
  return `${state}\n\nQueue (${songs.length} songs, ${note}), built in ${((Date.now() - t) / 1000).toFixed(1)}s:\n${listed(songs)}`;
}
