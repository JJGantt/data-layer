-- Non-Local Frame: each date's fixed lists (Wikipedia's On this day, Wikidata's works and births), fetched once and
-- kept, so a date's research never depends on the public endpoints answering at that moment (non-local-frame
-- docs/holidays.md § Researching a date). One row per date and source, written by the Mac's request worker
-- (faces/date_sources.py), refetched once each date has passed by 90 days so the year's new entries are in.
create table if not exists public.frame_date_lists (
  mmdd text not null,
  source text not null check (source in ('on_this_day', 'works', 'people')),
  data jsonb not null,
  fetched_at timestamptz not null default now(),
  primary key (mmdd, source)
);
alter table public.frame_date_lists enable row level security;
