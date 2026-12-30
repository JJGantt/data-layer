-- Each frame's system log, sent up as it is written (non-local-frame frame/journal.py), so it can be read from any
-- machine and while the frame is off. Read with the service key only (non-local-frame bin/frame-log). A row is one
-- batch: lines is [[epoch ms, unit, priority, message], ...]. Kept 14 days.
create table public.frame_journal (
  id bigint generated always as identity primary key,
  frame text not null default (auth.jwt() -> 'app_metadata' ->> 'frame'),
  first_at timestamptz not null,
  last_at timestamptz not null,
  lines jsonb not null,
  received_at timestamptz not null default now()
);
create index frame_journal_frame on public.frame_journal (frame, last_at);
create index frame_journal_received on public.frame_journal (received_at);
alter table public.frame_journal enable row level security;
revoke all on public.frame_journal from public, anon, authenticated;
grant insert (first_at, last_at, lines) on public.frame_journal to authenticated;
create policy frame_journal_own on public.frame_journal for insert to authenticated
  with check (public.is_frame() and frame = (auth.jwt() -> 'app_metadata' ->> 'frame'));
select cron.schedule('frame-journal-trim', '41 4 * * *',
  $$ delete from public.frame_journal where received_at < now() - interval '14 days' $$);
