-- Non-Local Frame guests in the drawing chain game (non-local-frame docs/games.md § Invited guests): a guest session
-- may be made on a waiting 'telephone' game, as on Ghost and Codenames. Its steps are frame_game_steps rows (00275),
-- which the game server writes for a guest as the emulator frame user. A guest joins before Go only: the game's plan
-- of who plays which step is fixed when it starts.

create or replace function public.frame_guest_create(p_host_user_id uuid, p_game_id uuid, p_invite_hash text, p_host_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype; lobby public.frame_games%rowtype; host_person text;
begin
  if not public.frame_guest_server() then raise exception 'not the game server' using errcode = '42501'; end if;
  select * into lobby from public.frame_games where id = p_game_id and active for update;
  host_person := coalesce(lobby.state ->> 'host_person', '');
  if not found or lobby.state -> 'lobby' is distinct from 'true'::jsonb
     or not ((host_person <> '' and lobby.state ->> 'host_user' is not distinct from p_host_user_id::text)
             or (host_person = '' and exists (select 1 from public.frame_households
                                              where user_id = p_host_user_id and household = lobby.state ->> 'host'))) then
    raise exception 'no game of this host is waiting' using errcode = '22023';
  end if;
  if lobby.kind not in ('ghost', 'clue', 'telephone') then raise exception 'unsupported game' using errcode = '22023'; end if;
  if lobby.state ? 'guest_session_id' then raise exception 'guests are already invited' using errcode = '23505'; end if;
  insert into public.frame_guest_games (host_user_id, kind, mode, host_player, host_person, family_players,
      invite_hash, host_hash, game_id)
    values (p_host_user_id, lobby.kind, 'invite', lobby.state ->> 'host', host_person,
      public.frame_lobby_family(lobby.state), p_invite_hash, p_host_hash, p_game_id)
    returning * into g;
  update public.frame_games set state = state || jsonb_build_object('guest_session_id', g.id), rev = rev + 1,
    updated_at = now() where id = p_game_id;
  return jsonb_build_object('id', g.id, 'status', g.status, 'created_at', g.created_at, 'game_id', p_game_id);
end $$;
revoke all on function public.frame_guest_create(uuid, uuid, text, text) from public, anon;

create or replace function public.frame_guest_join(p_id uuid, p_invite_hash text, p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  g public.frame_guest_games%rowtype;
  guest_id text;
  clean_name text := regexp_replace(btrim(coalesce(p_name, '')), '[[:cntrl:]]', '', 'g');
  game_state jsonb;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  if length(clean_name) < 1 or length(clean_name) > 40 then
    raise exception 'name must be 1 to 40 characters' using errcode = '22023';
  end if;
  select * into g from public.frame_guest_games where id = p_id for update;
  if not found or g.invite_hash <> p_invite_hash or g.status not in ('lobby', 'playing') then
    raise exception 'this game invitation is no longer available' using errcode = '42501';
  end if;
  -- The drawing chain game's plan of who plays which step is fixed at Go, so nobody joins one under way.
  if g.kind = 'telephone' and g.status = 'playing' then
    raise exception 'this game has already started' using errcode = '42501';
  end if;
  guest_id := 'guest:' || clean_name || ':' || gen_random_uuid()::text;
  g.guests := g.guests || jsonb_build_array(jsonb_build_object('id', guest_id, 'name', clean_name, 'ready', true));
  update public.frame_guest_games set guests = g.guests where id = p_id;
  if g.status = 'playing' and g.game_id is not null then
    select state into game_state from public.frame_games where id = g.game_id and active for update;
    if found then
      if g.kind = 'ghost' then
        game_state := jsonb_set(game_state, '{players}', coalesce(game_state -> 'players', '[]'::jsonb) || jsonb_build_array(guest_id));
        game_state := jsonb_set(game_state, '{letters}', coalesce(game_state -> 'letters', '{}'::jsonb) || jsonb_build_object(guest_id, 0));
      elsif g.kind = 'clue' then
        game_state := jsonb_set(game_state, '{pending_players}', coalesce(game_state -> 'pending_players', '[]'::jsonb) || jsonb_build_array(guest_id));
      end if;
      game_state := jsonb_set(game_state, '{player_names}', coalesce(game_state -> 'player_names', '{}'::jsonb) || jsonb_build_object(guest_id, clean_name));
      update public.frame_games set state = game_state, rev = rev + 1, updated_at = now() where id = g.game_id;
    end if;
  end if;
  perform realtime.send(jsonb_build_object('status', g.status, 'guests', g.guests), 'lobby', 'guest-session:' || p_id::text, false);
  return jsonb_build_object('guest_id', guest_id, 'name', clean_name, 'guests', g.guests);
end $$;
revoke all on function public.frame_guest_join(uuid, text, text) from public, anon;
grant execute on function public.frame_guest_join(uuid, text, text) to authenticated;
