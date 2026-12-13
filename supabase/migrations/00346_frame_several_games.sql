-- Non-Local Frame: several games at once (non-local-frame docs/games.md § Several games at once).
--
-- Any number of games may be going on or waiting for their players at the same time, as long as nobody is in two of
-- them: the players of the active games are disjoint, a household playing as one counting as every one of its people.
-- Different people of one household may play in different games. This replaces 00285's one game at a time
-- (frame_games_one_at_a_time, and frame_lobby_open refusing while any game is active) with one trigger that refuses any
-- active game holding someone another active game holds, whoever writes it: a frame or phone opening, picking for or
-- starting a waiting game, the guest server, a move. The rule is games.js playersClash, kept in step with this.

-- The household of a player: a person's (games.js PEOPLE), or the id itself (a household, a guest).
create or replace function public.frame_player_household(p text) returns text
language sql immutable as $$
  select case p when 'p-jared' then 'jared' when 'p-alyssa' then 'nash' when 'p-justin' then 'nash'
                when 'p-patti' then 'gantt' when 'p-jim' then 'gantt' when 'p-stuart' then 'slyter'
                when 'p-megan' then 'slyter' else p end
$$;

-- Whether the drawing chain game has every step of every chain done (games.js teleFinished).
create or replace function public.frame_tele_finished(s jsonb) returns boolean
language sql immutable as $$
  select coalesce(bool_and((k = 0 and not coalesce(s -> 'own' = 'true'::jsonb, false))
                           or coalesce(s -> 'done', '[]'::jsonb) ? (c || ':' || k)), true)
  from generate_series(0, jsonb_array_length(coalesce(s -> 'players', '[]'::jsonb)) - 1) c,
       generate_series(0, coalesce((s -> 'lens' ->> c)::int, (s ->> 'len')::int, 0) - 1) k
$$;

-- Whom a game holds (games.js gamePlayers): a waiting game everyone picked (frame_lobby_family), a game going on its
-- players still in it (one who left is free again), a finished game nobody.
create or replace function public.frame_game_holds(p_kind text, p_state jsonb) returns text[]
language sql immutable as $$
  select case
    when p_state -> 'lobby' = 'true'::jsonb then
      array(select jsonb_array_elements_text(public.frame_lobby_family(p_state)))
    when coalesce(p_state ->> 'winner', '') <> '' or p_state -> 'ended' = 'true'::jsonb
         or (p_kind = 'telephone' and p_state ? 'players' and public.frame_tele_finished(p_state)) then '{}'::text[]
    else array(
      select distinct p from jsonb_array_elements_text(
        case when p_kind = 'clue' then coalesce(p_state -> 'teams' -> 'a', '[]'::jsonb) || coalesce(p_state -> 'teams' -> 'b', '[]'::jsonb)
             else coalesce(p_state -> 'players', '[]'::jsonb) end) p
      where not coalesce(p_state -> 'sittingOut', '[]'::jsonb) ? p)
  end
$$;

-- Whether two sets of players overlap: the same player, or a household and one of its people (games.js playersClash).
create or replace function public.frame_players_clash(a text[], b text[]) returns boolean
language sql immutable as $$
  select exists (select 1 from unnest(a) x, unnest(b) y
                 where x = y or public.frame_player_household(x) = y or x = public.frame_player_household(y))
$$;

-- Every active game's players apart from every other's. Checked only when a game's players change (a move that leaves
-- them as they were is not), under one lock, so two devices taking the same person at once cannot both win.
create or replace function public.frame_games_players_apart() returns trigger
language plpgsql security definer set search_path = public as $$
declare mine text[] := public.frame_game_holds(new.kind, new.state);
begin
  if cardinality(mine) = 0 then return new; end if;
  if tg_op = 'UPDATE' and old.active and mine = public.frame_game_holds(old.kind, old.state) then return new; end if;
  perform pg_advisory_xact_lock(hashtext('frame_games_players_apart'));
  if exists (select 1 from public.frame_games g where g.active and g.id <> new.id
             and public.frame_players_clash(mine, public.frame_game_holds(g.kind, g.state))) then
    raise exception 'a player is in another game' using errcode = '23505';
  end if;
  return new;
end $$;
create trigger frame_games_players_apart before insert or update on public.frame_games
for each row when (new.active) execute function public.frame_games_players_apart();

drop trigger frame_games_one_at_a_time on public.frame_games;
drop function public.frame_games_one_at_a_time();

-- 00286's frame_lobby_open without its refusal while any game is active: the trigger above decides.
create or replace function public.frame_lobby_open(p_kind text, p_host text, p_started_by text, p_host_person text,
  p_invites jsonb, p_extra jsonb default '{}'::jsonb, p_own jsonb default '[]'::jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare gid uuid; st jsonb; frame_host boolean := coalesce(p_host_person, '') = '';
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  if p_kind not in ('ghost', 'clue', 'telephone') or coalesce(p_host, '') = '' or coalesce(p_started_by, '') = '' then
    raise exception 'unsupported game' using errcode = '22023';
  end if;
  st := coalesce(p_extra, '{}'::jsonb) || jsonb_build_object('lobby', true, 'startedBy', p_started_by, 'host', p_host,
    'host_person', coalesce(p_host_person, ''), 'host_user', auth.uid()::text);
  st := st || jsonb_build_object('invites', public.frame_lobby_invites('{}'::jsonb, p_invites, p_host, frame_host),
    'host_players', public.frame_lobby_own(st, coalesce(p_own, '[]'::jsonb)));
  insert into public.frame_games (kind, state) values (p_kind, st) returning id into gid;
  return gid;
end $$;
