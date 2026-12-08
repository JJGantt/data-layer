-- Non-Local Frame: a game a household's frame opened is hosted by that household, so the phones of its people host
-- it too (non-local-frame docs/games.md § Invited guests). Each may change the invitations, start and cancel it
-- (frame_lobby_hosted), and invite guests to it (frame_guest_create), which a frame cannot do itself. A game a
-- phone opened is still hosted by that person alone.
create or replace function public.frame_lobby_hosted(p_id uuid) returns public.frame_games
language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; me text; host_person text;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  select * into g from public.frame_games where id = p_id and active for update;
  if not found or g.state -> 'lobby' is distinct from 'true'::jsonb then
    raise exception 'no game is waiting' using errcode = '22023';
  end if;
  me := coalesce(auth.jwt() -> 'app_metadata' ->> 'person', '');
  if me <> '' and me not like 'p-%' then me := 'p-' || me; end if;
  host_person := coalesce(g.state ->> 'host_person', '');
  if not (g.state ->> 'host_user' is not distinct from auth.uid()::text
          or public.frame_guest_server()
          or (host_person <> '' and me = host_person)
          or (host_person = '' and exists (select 1 from public.frame_households
                                           where user_id = auth.uid() and household = g.state ->> 'host'))) then
    raise exception 'only the host' using errcode = '42501';
  end if;
  return g;
end $$;
revoke all on function public.frame_lobby_hosted(uuid) from public, anon, authenticated;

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
  if lobby.kind not in ('ghost', 'clue') then raise exception 'unsupported game' using errcode = '22023'; end if;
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
