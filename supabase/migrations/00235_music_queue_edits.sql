-- Editing the queue on the HomePods from the hub's music pane (data-layer src/musicQueueEdit.ts,
-- README § Editing the queue).
--
-- music_plays.removed: catalog ids taken out of that queue before they played. Each one was counted as a
--   skip (music_skip) when it was removed; the HomePod listener sends `next` when one of them starts.
-- music_listens.end_reason 'removed': a song the listener moved past for that reason. Not a skip, since the
--   removal already counted as one.
-- Both tables join the realtime publication so the hub's pane follows the song changing and the queue
-- being edited without asking.
alter table music_plays add column if not exists removed text[] not null default '{}';

alter table music_listens drop constraint if exists music_listens_end_reason_check;
alter table music_listens add constraint music_listens_end_reason_check
  check (end_reason in ('next', 'replaced', 'stopped', 'removed'));

alter publication supabase_realtime add table public.music_plays;
alter publication supabase_realtime add table public.music_listens;
