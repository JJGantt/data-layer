-- MUSIC PLAYS — what the assistant put on the HomePods (data-layer homepods.ts, README § The HomePods).
--
-- One row per `homepods play` that started: the songs queued, in order, as [{id, name, artist, album}].
-- It is what keeps a music pick from repeating what was played for him lately. Siri's own plays are not
-- here; Apple's recently played (apple_music `recent`) has those, and they are the repeats to avoid.
-- `source` is how it was asked for: songs (a hand-picked queue), album or playlist, with `source_id`.
create table if not exists music_plays (
  id bigint generated always as identity primary key,
  played_at timestamptz not null default now(),
  speakers text[] not null default '{}',
  source text not null check (source in ('songs', 'album', 'playlist', 'mixed')),
  source_id text,
  shuffle boolean not null default false,
  songs jsonb not null default '[]'
);
create index if not exists music_plays_played_at on music_plays (played_at desc);
alter table music_plays enable row level security;
