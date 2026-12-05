-- Non-Local Frame games (non-local-frame docs/games.md): which household each frame belongs to, and the
-- games the households play on their frames.

-- Each frame user plays for one household. A household is one of the family's four (jared, slyter,
-- gantt, nash); the frames read the whole table to know whose frame is whose.
create table public.frame_households (
  user_id   uuid primary key references auth.users (id) on delete cascade,
  household text not null check (household in ('jared', 'slyter', 'gantt', 'nash'))
);
alter table public.frame_households enable row level security;
revoke all on public.frame_households from anon, authenticated;
grant select on public.frame_households to authenticated;
create policy frame_households_read on public.frame_households
  for select to authenticated using (public.is_frame());

-- The test frames: the phone emulator plays for Jared, the Pi on the bench for the Gantts, the Mac's
-- development frame for the Nashes.
insert into public.frame_households (user_id, household)
select id, h from (values
  ('frame-emulator@frames.non-local-frame.local', 'jared'),
  ('frame-pi-bench@frames.non-local-frame.local', 'gantt'),
  ('frame-mac-dev@frames.non-local-frame.local', 'nash')) as v(email, h)
join auth.users u on u.email = v.email
on conflict (user_id) do nothing;

-- One row per game. state is the whole game (its rules are in non-local-frame frame/qml/games.js); a
-- move replaces it, and rev guards against two frames moving from the same state: a move is written
-- only where rev still equals the rev it was made on, and adds one.
create table public.frame_games (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('ghost', 'clue', 'ladder', 'draw')),
  state      jsonb not null,
  rev        integer not null default 0,
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index frame_games_active on public.frame_games (active, updated_at desc);

alter table public.frame_games enable row level security;
revoke all on public.frame_games from anon, authenticated;
grant select, insert, update on public.frame_games to authenticated;
create policy frame_games_read on public.frame_games
  for select to authenticated using (public.is_frame());
create policy frame_games_add on public.frame_games
  for insert to authenticated with check (public.is_frame());
create policy frame_games_move on public.frame_games
  for update to authenticated using (public.is_frame()) with check (public.is_frame());

alter publication supabase_realtime add table public.frame_games;
