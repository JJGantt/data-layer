-- Preserve Apple Music's classification so the queue builder can keep spoken word out of music queues.
alter table music_library add column if not exists genre_names text[] not null default '{}';
alter table music_library add column if not exists media_kind text;
