-- Non-Local Frame guest games (docs in non-local-frame/docs/games.md § Invited guests), made private.
-- No frame user reads or writes frame_guest_games any more: not the family frames, not the phones, and not the
-- emulator frame user, whose token the emulator page in a browser also holds. The game server (non-local-frame
-- web/server.py) reaches a session only through the functions below, each gated on the SHA-256 of a link secret
-- that only the host phone and the guests hold, so the table and its hashes are out of every client's reach.
-- The host phone hears a session change on the same public broadcast topic as the guest page
-- (guest-session:<id>), so the table leaves the realtime publication.
drop policy frame_guest_games_frame_read on public.frame_guest_games;
drop policy frame_guest_games_server_write on public.frame_guest_games;
revoke all on public.frame_guest_games from anon, authenticated;
alter publication supabase_realtime drop table public.frame_guest_games;

-- The game server signs in as the emulator frame user.
create or replace function public.frame_guest_server() returns boolean
language sql stable as $$
  select public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '') = 'emulator'
$$;
revoke all on function public.frame_guest_server() from public, anon;
grant execute on function public.frame_guest_server() to authenticated;

-- A session made by a hosting phone, which the server has already checked (web/server.py). Mode is the menu's
-- Household or Individual; guests join either.
create or replace function public.frame_guest_create(p_host_user_id uuid, p_kind text, p_mode text, p_host_player text,
  p_host_person text, p_family_players jsonb, p_invite_hash text, p_host_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype;
begin
  if not public.frame_guest_server() then raise exception 'not the game server' using errcode = '42501'; end if;
  if p_kind not in ('ghost', 'clue') or p_mode not in ('household', 'individual') then
    raise exception 'unsupported game' using errcode = '22023';
  end if;
  insert into public.frame_guest_games (host_user_id, kind, mode, host_player, host_person, family_players, invite_hash, host_hash)
    values (p_host_user_id, p_kind, p_mode, p_host_player, p_host_person, p_family_players, p_invite_hash, p_host_hash)
    returning * into g;
  return jsonb_build_object('id', g.id, 'status', g.status, 'created_at', g.created_at);
end $$;
revoke all on function public.frame_guest_create(uuid, text, text, text, text, jsonb, text, text) from public, anon;
grant execute on function public.frame_guest_create(uuid, text, text, text, text, jsonb, text, text) to authenticated;

-- A session as its guest link sees it (null for a wrong secret), without either hash or the host's user id.
create or replace function public.frame_guest_session(p_id uuid, p_invite_hash text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype;
begin
  if not public.frame_guest_server() then raise exception 'not the game server' using errcode = '42501'; end if;
  select * into g from public.frame_guest_games where id = p_id and invite_hash = p_invite_hash;
  if not found then return null; end if;
  return to_jsonb(g) - 'invite_hash' - 'host_hash' - 'host_user_id';
end $$;
revoke all on function public.frame_guest_session(uuid, text) from public, anon;
grant execute on function public.frame_guest_session(uuid, text) to authenticated;

-- A session as its host sees it (null for a wrong secret), without either hash; the server checks host_user_id.
create or replace function public.frame_guest_host_session(p_id uuid, p_host_hash text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype;
begin
  if not public.frame_guest_server() then raise exception 'not the game server' using errcode = '42501'; end if;
  select * into g from public.frame_guest_games where id = p_id and host_hash = p_host_hash;
  if not found then return null; end if;
  return to_jsonb(g) - 'invite_hash' - 'host_hash';
end $$;
revoke all on function public.frame_guest_host_session(uuid, text) from public, anon;
grant execute on function public.frame_guest_host_session(uuid, text) to authenticated;

-- Go: the game starts with exactly the players the host left selected. p_family_players are the selected
-- households or people, p_guests the selected guests (each joined and not removed); a joined guest left out is
-- recorded as removed, so their link tells them they are not playing. No guest has to have joined: one who
-- joins later is placed in the game under way (frame_guest_join).
drop function public.frame_guest_start(uuid, text, jsonb);
create or replace function public.frame_guest_start(p_id uuid, p_host_hash text, p_state jsonb,
  p_family_players jsonb, p_guests jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  g public.frame_guest_games%rowtype;
  new_game_id uuid;
  names jsonb := '{}'::jsonb;
  entry jsonb;
  pick text;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  select * into g from public.frame_guest_games where id = p_id for update;
  if not found or g.host_hash <> p_host_hash or g.status <> 'lobby' then
    raise exception 'this game cannot be started' using errcode = '42501';
  end if;
  if jsonb_typeof(p_family_players) <> 'array' or jsonb_array_length(p_family_players) < 1
     or jsonb_typeof(p_guests) <> 'array' then
    raise exception 'invalid players' using errcode = '22023';
  end if;
  for pick in select value #>> '{}' from jsonb_array_elements(p_guests) loop
    if g.removed @> jsonb_build_array(pick)
       or not exists (select 1 from jsonb_array_elements(g.guests) x where x ->> 'id' = pick) then
      raise exception 'guest not in this session' using errcode = '22023';
    end if;
  end loop;
  for entry in select value from jsonb_array_elements(g.guests) loop
    if p_guests @> jsonb_build_array(entry ->> 'id') then
      names := names || jsonb_build_object(entry ->> 'id', entry ->> 'name');
    elsif not (g.removed @> jsonb_build_array(entry ->> 'id')) then
      g.removed := g.removed || jsonb_build_array(entry ->> 'id');
    end if;
  end loop;
  insert into public.frame_games (kind, state) values
    (g.kind, p_state || jsonb_build_object('guest_session_id', p_id, 'player_names', names, 'host_person', g.host_person)) returning id into new_game_id;
  update public.frame_guest_games set status = 'playing', game_id = new_game_id, started_at = now(),
    family_players = p_family_players, removed = g.removed where id = p_id;
  perform realtime.send(jsonb_build_object('status', 'playing', 'game_id', new_game_id, 'removed', g.removed),
    'lobby', 'guest-session:' || p_id::text, false);
  return new_game_id;
end $$;
revoke all on function public.frame_guest_start(uuid, text, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.frame_guest_start(uuid, text, jsonb, jsonb, jsonb) to authenticated;

-- Deselecting a guest in the menu is the host's own choice until Go, not a write; nothing removes a guest
-- one by one any more.
drop function public.frame_guest_remove(uuid, text, text);
