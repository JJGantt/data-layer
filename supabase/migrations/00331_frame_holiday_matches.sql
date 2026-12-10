-- Non-Local Frame: every run of the day pipeline's matcher (non-local-frame faces/day_plan.py, docs/holidays.md
-- § The daily pipeline), kept so its choices can be read back and its instructions changed from what it did: the
-- date, how many photos were wanted and offered, each photo it chose with the idea and its reason, and its note on
-- a shortfall. Each request it asked for carries its own pick in frame_holiday_requests.match.
-- Only admin frame users (app_metadata.admin) may read; the Mac writes with the service key.
create table public.frame_holiday_matches (
  id bigint generated always as identity primary key,
  holiday text not null,
  run_at timestamptz not null default now(),
  wanted int not null,
  offered int not null,
  picks jsonb not null default '[]',
  note text not null default '',
  rules int
);

create index frame_holiday_matches_holiday on public.frame_holiday_matches (holiday, run_at desc);

alter table public.frame_holiday_matches enable row level security;
revoke all on public.frame_holiday_matches from anon, authenticated;
grant select on public.frame_holiday_matches to authenticated;
create policy frame_holiday_matches_admin_read on public.frame_holiday_matches
  for select to authenticated
  using (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true');

alter table public.frame_holiday_requests add column match jsonb;
