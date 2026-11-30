-- What actually played on the HomePods, whoever started it (Siri, the assistant, his phone), recorded by
-- the HomePod listener (homepods/listener.py, README § The HomePod listener).
--
-- music_listens: one row per song that played on a group's leading HomePod. heard_s is how far in it got;
--   end_reason is 'next' (another song began while this one was playing), 'replaced' (the assistant put a
--   new queue on: a music_plays row was written just before) or 'stopped' (it paused or went idle and
--   something else began later). skipped = 'next' with more than 10 s of the song left.
-- music_volume_changes: every volume change a HomePod reports, with what was playing.
-- music_skip(catalog_id) adds one skip to music_skips (00230), which the queue builder weighs.
create table if not exists music_listens (
  id bigint generated always as identity primary key,
  machine text not null,
  speaker text not null,
  catalog_id text,
  title text,
  artist text,
  album text,
  started_at timestamptz not null,
  ended_at timestamptz,
  heard_s integer,
  duration_s integer,
  end_reason text check (end_reason in ('next', 'replaced', 'stopped')),
  skipped boolean not null default false
);
create index if not exists music_listens_started on music_listens (started_at desc);
alter table music_listens enable row level security;

create table if not exists music_volume_changes (
  id bigint generated always as identity primary key,
  machine text not null,
  speaker text not null,
  at timestamptz not null default now(),
  from_level integer,
  to_level integer not null,
  catalog_id text,
  title text
);
create index if not exists music_volume_changes_at on music_volume_changes (at desc);
alter table music_volume_changes enable row level security;

create or replace function music_skip(song text) returns integer language sql as $$
  insert into music_skips (catalog_id, skips, last_skip_at) values (song, 1, now())
  on conflict (catalog_id) do update set skips = music_skips.skips + 1, last_skip_at = now()
  returning skips;
$$;
