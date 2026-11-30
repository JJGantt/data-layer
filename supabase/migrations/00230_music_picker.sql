-- MUSIC PICKER — what the queue builder (src/musicQueue.ts, docs/MUSIC-PICKING.md) draws from.
--
-- music_library: his Apple Music library, one row per song with a catalog id, copied by
--   musicLibrary.sync (the API has no change feed, and a full read is ~136 calls / ~3 min, so it is
--   read from here, never live). `favorite` = in his Apple Music Favorite Songs.
-- music_artists: per artist (keyed by lower-cased name), the Apple catalog id, the artist's songs in
--   Apple's popularity order (`ranking`: [{id, name}]) and Last.fm similar artists (`similar_artists`:
--   [{name, match}]), each with when it was fetched. A cache filled on demand.
-- music_skips: how many times each song has been skipped (filled by the HomePod listener).
-- music_settings: the tunable weights, one row (id 1), read on every build.
create table if not exists music_library (
  catalog_id text primary key,
  library_id text,
  name text not null,
  artist text not null,
  album text,
  added_at timestamptz,
  favorite boolean not null default false,
  synced_at timestamptz not null default now()
);
create index if not exists music_library_artist on music_library (lower(artist));
alter table music_library enable row level security;

create table if not exists music_artists (
  key text primary key,
  name text not null,
  apple_id text,
  ranking jsonb,
  ranking_at timestamptz,
  similar_artists jsonb,
  similar_at timestamptz
);
alter table music_artists enable row level security;

create table if not exists music_skips (
  catalog_id text primary key,
  skips integer not null default 0,
  last_skip_at timestamptz
);
alter table music_skips enable row level security;

create table if not exists music_settings (
  id integer primary key default 1 check (id = 1),
  params jsonb not null,
  updated_at timestamptz not null default now()
);
alter table music_settings enable row level security;
insert into music_settings (id, params) values (1, '{
  "length": 50,
  "artist_share": 0.2,
  "library_share": 0.7,
  "rank_scale": 10,
  "rank_exponent": 0.7,
  "favorite_multiplier": 2,
  "skip_scale": 5,
  "similarity_floor": 0
}') on conflict (id) do nothing;
