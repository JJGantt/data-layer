-- When the music library copy (music_library, 00230) was last brought current, one row (id 1).
-- full_synced_at / full_synced_by: the last whole-library re-read (weekly; the only way removals are seen).
-- recent_checked_at: the newest "recently added" entry already folded in by the quick check each build does.
-- favorites_modified_at: Favorite Songs' lastModifiedDate when its contents were last copied.
create table if not exists music_sync_state (
  id integer primary key default 1 check (id = 1),
  full_synced_at timestamptz,
  full_synced_by text,
  recent_checked_at timestamptz,
  favorites_modified_at timestamptz
);
alter table music_sync_state enable row level security;
insert into music_sync_state (id, full_synced_at, full_synced_by)
  select 1, max(synced_at), 'mac' from music_library on conflict (id) do nothing;
