-- Non-Local Frame's picture-telephone game (non-local-frame docs/games.md § The drawing chain game): kind
-- 'telephone' on frame_games, and one row per step of a chain (a prompt written, a drawing, a guess). Each player
-- works through their own steps at their own pace, so steps are inserted rather than written into the game's
-- state: two players finishing at once never collide. The game row's state keeps only which steps are done
-- (written rev-guarded as for any move), which is what every frame and phone listens to over realtime.

alter table public.frame_games drop constraint frame_games_kind_check;
alter table public.frame_games add constraint frame_games_kind_check
  check (kind in ('ghost', 'clue', 'ladder', 'draw', 'telephone'));

create table public.frame_game_steps (
  game_id    uuid not null references public.frame_games (id) on delete cascade,
  chain      integer not null check (chain >= 0),
  step       integer not null check (step >= 0),
  player     text not null,
  kind       text not null check (kind in ('prompt', 'draw', 'guess')),
  text       text,               -- a prompt or a guess
  strokes    jsonb,              -- a drawing: ink.js strokes, in fractions of the drawing's own width and height
  aspect     real,               -- a drawing's width over its height, as it was drawn
  created_at timestamptz not null default now(),
  primary key (game_id, chain, step)
);

alter table public.frame_game_steps enable row level security;
revoke all on public.frame_game_steps from anon, authenticated;
grant select, insert on public.frame_game_steps to authenticated;
create policy frame_game_steps_read on public.frame_game_steps
  for select to authenticated using (public.is_frame());
create policy frame_game_steps_add on public.frame_game_steps
  for insert to authenticated with check (public.is_frame());
