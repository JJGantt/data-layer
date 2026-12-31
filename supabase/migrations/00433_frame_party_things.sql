-- Family frame: New Year's Eve's things to touch (non-local-frame docs/holidays.md § New Year's Eve).
-- The switch: off, the day's versions wear their party hats and nothing else. Heard over realtime with the rest of frame_clock.
alter table public.frame_clock add column party_things boolean not null default false;

-- One row per touch: what it set off (`act`), the seed every screen plays the same variation from, and, for a hat or a balloon, where
-- on the photo it was (fractions of the whole photo). Screens hear a touch as a broadcast; a row is only read by one that shows the
-- photo later, for what is left on it.
create table public.frame_touches (
  id            uuid primary key default gen_random_uuid(),
  version_guid  text not null references public.frame_holiday_media (guid) on delete cascade,
  act           text not null check (length(act) <= 24),
  seed          bigint,
  x             real,
  y             real,
  house         text check (length(house) <= 24),
  author        uuid not null default auth.uid(),
  created_at    timestamptz not null default now()
);
create index frame_touches_version on public.frame_touches (version_guid, created_at);

alter table public.frame_touches enable row level security;
revoke all on public.frame_touches from anon, authenticated;
grant select, insert on public.frame_touches to authenticated;
create policy frame_touches_read on public.frame_touches
  for select to authenticated using (public.is_frame());
create policy frame_touches_add on public.frame_touches
  for insert to authenticated with check (public.is_frame() and author = auth.uid());
