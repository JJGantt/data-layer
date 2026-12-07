-- Non-Local Frame: starting a game by invitation (non-local-frame docs/games.md § Starting a game).
--
-- The host picks households and people from one list; each one picked is invited, and the family answers on a
-- frame or a phone. From the first invite until Go or Cancel the game waits in a frame_games row of its own, its
-- state {"lobby": true, ...}: every frame and phone already reads frame_games, so they all see a game in progress
-- (and the invitations meant for them), and none can start another. The row holds who started it, the host, and
-- each invitation with its answer; never a guest link, a hash or a guest. Guests invited from a phone have a
-- frame_guest_games session attached to the same row (00280, 00281), which stays readable by no frame user.
--
-- Every write to a waiting game goes through the functions below: the host's device (the user that opened it)
-- invites, withdraws, starts and cancels; an invitation is answered from the invited household's frame or one of
-- its people's phones, or a person's own phone or their household's frame.

-- Sessions waiting from before this migration have no game row; they cannot be started any more.
update public.frame_guest_games set status = 'cancelled', ended_at = now() where status = 'lobby' and game_id is null;

-- One game at a time: while a game waits for its players nothing else starts, whoever writes it.
create or replace function public.frame_games_one_at_a_time() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.frame_games where active and state -> 'lobby' = 'true'::jsonb and id <> new.id) then
    raise exception 'a game is waiting for its players' using errcode = '23505';
  end if;
  return new;
end $$;
create trigger frame_games_one_at_a_time before insert on public.frame_games
for each row when (new.active) execute function public.frame_games_one_at_a_time();

-- The waiting game, locked, for the host's own writes.
create or replace function public.frame_lobby_hosted(p_id uuid) returns public.frame_games
language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  select * into g from public.frame_games where id = p_id and active for update;
  if not found or g.state -> 'lobby' is distinct from 'true'::jsonb then
    raise exception 'no game is waiting' using errcode = '22023';
  end if;
  if g.state ->> 'host_user' is distinct from auth.uid()::text then
    raise exception 'only the host' using errcode = '42501';
  end if;
  return g;
end $$;
revoke all on function public.frame_lobby_hosted(uuid) from public, anon, authenticated;

-- p_invites: [{id, household}], everyone the host has picked besides themself. An id already invited keeps its
-- answer; one left out is withdrawn.
create or replace function public.frame_lobby_invites(p_old jsonb, p_invites jsonb, p_host text) returns jsonb
language plpgsql immutable as $$
declare out jsonb := '{}'::jsonb; e jsonb; pid text;
begin
  if jsonb_typeof(p_invites) <> 'array' then raise exception 'invalid invitations' using errcode = '22023'; end if;
  for e in select value from jsonb_array_elements(p_invites) loop
    pid := e ->> 'id';
    if pid is null or pid = '' or pid = p_host or pid like 'guest:%' or coalesce(e ->> 'household', '') = ''
       or out ? pid then
      raise exception 'invalid invitations' using errcode = '22023';
    end if;
    out := out || jsonb_build_object(pid, jsonb_build_object('household', e ->> 'household',
      'status', coalesce(p_old -> pid ->> 'status', 'invited')));
  end loop;
  return out;
end $$;

-- The host's first invitation (or Invite guests) opens the waiting game. Refused while any game is on.
create or replace function public.frame_lobby_open(p_kind text, p_host text, p_started_by text, p_host_person text,
  p_invites jsonb, p_extra jsonb default '{}'::jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare gid uuid;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  if p_kind not in ('ghost', 'clue', 'telephone') or coalesce(p_host, '') = '' or coalesce(p_started_by, '') = '' then
    raise exception 'unsupported game' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('frame_games_one_at_a_time'));
  if exists (select 1 from public.frame_games where active) then
    raise exception 'a game is in progress' using errcode = '23505';
  end if;
  insert into public.frame_games (kind, state) values (p_kind, coalesce(p_extra, '{}'::jsonb) || jsonb_build_object(
      'lobby', true, 'startedBy', p_started_by, 'host', p_host, 'host_person', coalesce(p_host_person, ''),
      'host_user', auth.uid()::text, 'invites', public.frame_lobby_invites('{}'::jsonb, p_invites, p_host)))
    returning id into gid;
  return gid;
end $$;

create or replace function public.frame_lobby_invite(p_id uuid, p_invites jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; inv jsonb;
begin
  g := public.frame_lobby_hosted(p_id);
  inv := public.frame_lobby_invites(g.state -> 'invites', p_invites, g.state ->> 'host');
  update public.frame_games set state = jsonb_set(state, '{invites}', inv), rev = rev + 1, updated_at = now() where id = p_id;
  return inv;
end $$;

-- Accept or decline: a household's invitation from that household's frame or any of its people's phones; a
-- person's from their own phone or their household's frame. A phone (a sign-in naming its person) answers only for
-- its person and their household.
create or replace function public.frame_lobby_answer(p_id uuid, p_player text, p_accept boolean)
returns text language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; inv jsonb; me text; ours boolean;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  select * into g from public.frame_games where id = p_id and active for update;
  if not found or g.state -> 'lobby' is distinct from 'true'::jsonb then raise exception 'no game is waiting' using errcode = '22023'; end if;
  inv := g.state -> 'invites' -> p_player;
  if inv is null then raise exception 'not invited' using errcode = '22023'; end if;
  me := auth.jwt() -> 'app_metadata' ->> 'person';
  if me is not null and me <> '' and me not like 'p-%' then me := 'p-' || me; end if;
  ours := exists (select 1 from public.frame_households where user_id = auth.uid() and household = inv ->> 'household');
  if not (case when coalesce(me, '') <> '' then p_player = me or (p_player = inv ->> 'household' and ours) else ours end) then
    raise exception 'not yours to answer' using errcode = '42501';
  end if;
  update public.frame_games set state = jsonb_set(state, array['invites', p_player, 'status'],
      to_jsonb(case when p_accept then 'accepted' else 'declined' end)), rev = rev + 1, updated_at = now()
    where id = p_id;
  return case when p_accept then 'accepted' else 'declined' end;
end $$;

-- Who a game's first state may hold: the host and every invitation accepted.
create or replace function public.frame_lobby_family(p_state jsonb) returns jsonb
language sql immutable as $$
  select jsonb_build_array(p_state ->> 'host') || coalesce((select jsonb_agg(key order by key) from jsonb_each(p_state -> 'invites')
    where value ->> 'status' = 'accepted'), '[]'::jsonb)
$$;
create or replace function public.frame_game_players(p_kind text, p_state jsonb) returns setof text
language sql immutable as $$
  select value #>> '{}' from jsonb_array_elements(case when p_kind = 'clue'
    then coalesce(p_state #> '{teams,a}', '[]'::jsonb) || coalesce(p_state #> '{teams,b}', '[]'::jsonb)
    else coalesce(p_state -> 'players', '[]'::jsonb) end)
$$;

-- Go with no guest session: the waiting game's row becomes the game. Its players must be the host and invitations
-- accepted, the host among them; anyone still invited is left out and their invitation goes with the lobby.
create or replace function public.frame_lobby_start(p_id uuid, p_state jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; fam jsonb;
begin
  g := public.frame_lobby_hosted(p_id);
  if g.state ? 'guest_session_id' then raise exception 'start it with its guests' using errcode = '22023'; end if;
  fam := public.frame_lobby_family(g.state);
  if exists (select 1 from public.frame_game_players(g.kind, p_state) p where not fam ? p)
     or not exists (select 1 from public.frame_game_players(g.kind, p_state) p where p = g.state ->> 'host') then
    raise exception 'the players are not the host and those who accepted' using errcode = '22023';
  end if;
  update public.frame_games set state = (p_state - 'lobby' - 'invites' - 'host_user')
      || jsonb_build_object('startedBy', g.state ->> 'startedBy', 'host_person', g.state ->> 'host_person'),
    rev = rev + 1, updated_at = now() where id = p_id;
  return p_id;
end $$;

-- Cancel: the waiting game ends, with any guest session on it (frame_guest_game_changed).
create or replace function public.frame_lobby_cancel(p_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  perform public.frame_lobby_hosted(p_id);
  update public.frame_games set active = false, updated_at = now() where id = p_id;
  return true;
end $$;

revoke all on function public.frame_lobby_open(text, text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.frame_lobby_invite(uuid, jsonb) from public, anon;
revoke all on function public.frame_lobby_answer(uuid, text, boolean) from public, anon;
revoke all on function public.frame_lobby_start(uuid, jsonb) from public, anon;
revoke all on function public.frame_lobby_cancel(uuid) from public, anon;
grant execute on function public.frame_lobby_open(text, text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.frame_lobby_invite(uuid, jsonb) to authenticated;
grant execute on function public.frame_lobby_answer(uuid, text, boolean) to authenticated;
grant execute on function public.frame_lobby_start(uuid, jsonb) to authenticated;
grant execute on function public.frame_lobby_cancel(uuid) to authenticated;

-- Invite guests (a phone hosting, through the game server): a guest session on the host's waiting game.
drop function public.frame_guest_create(uuid, text, text, text, text, jsonb, text, text);
create or replace function public.frame_guest_create(p_host_user_id uuid, p_game_id uuid, p_invite_hash text, p_host_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype; lobby public.frame_games%rowtype;
begin
  if not public.frame_guest_server() then raise exception 'not the game server' using errcode = '42501'; end if;
  select * into lobby from public.frame_games where id = p_game_id and active for update;
  if not found or lobby.state -> 'lobby' is distinct from 'true'::jsonb or lobby.state ->> 'host_user' is distinct from p_host_user_id::text
     or coalesce(lobby.state ->> 'host_person', '') = '' then
    raise exception 'no game of this host is waiting' using errcode = '22023';
  end if;
  if lobby.kind not in ('ghost', 'clue') then raise exception 'unsupported game' using errcode = '22023'; end if;
  if lobby.state ? 'guest_session_id' then raise exception 'guests are already invited' using errcode = '23505'; end if;
  insert into public.frame_guest_games (host_user_id, kind, mode, host_player, host_person, family_players,
      invite_hash, host_hash, game_id)
    values (p_host_user_id, lobby.kind, 'invite', lobby.state ->> 'host', lobby.state ->> 'host_person',
      public.frame_lobby_family(lobby.state), p_invite_hash, p_host_hash, p_game_id)
    returning * into g;
  update public.frame_games set state = state || jsonb_build_object('guest_session_id', g.id), rev = rev + 1,
    updated_at = now() where id = p_game_id;
  return jsonb_build_object('id', g.id, 'status', g.status, 'created_at', g.created_at, 'game_id', p_game_id);
end $$;
revoke all on function public.frame_guest_create(uuid, uuid, text, text) from public, anon;
grant execute on function public.frame_guest_create(uuid, uuid, text, text) to authenticated;

-- Go with guests: the waiting game's row becomes the game, with the host, those who accepted and the guests
-- selected (00281's checks on the guests).
create or replace function public.frame_guest_start(p_id uuid, p_host_hash text, p_state jsonb,
  p_family_players jsonb, p_guests jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  g public.frame_guest_games%rowtype;
  lobby public.frame_games%rowtype;
  names jsonb := '{}'::jsonb;
  entry jsonb;
  pick text;
  fam jsonb;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  select * into g from public.frame_guest_games where id = p_id for update;
  if not found or g.host_hash <> p_host_hash or g.status <> 'lobby' or g.game_id is null then
    raise exception 'this game cannot be started' using errcode = '42501';
  end if;
  select * into lobby from public.frame_games where id = g.game_id and active for update;
  if not found or lobby.state -> 'lobby' is distinct from 'true'::jsonb then
    raise exception 'this game cannot be started' using errcode = '42501';
  end if;
  if jsonb_typeof(p_family_players) <> 'array' or jsonb_array_length(p_family_players) < 1
     or jsonb_typeof(p_guests) <> 'array' then
    raise exception 'invalid players' using errcode = '22023';
  end if;
  fam := public.frame_lobby_family(lobby.state);
  if not (fam @> p_family_players) or not (p_family_players ? (lobby.state ->> 'host')) then
    raise exception 'the players are not the host and those who accepted' using errcode = '22023';
  end if;
  for pick in select value #>> '{}' from jsonb_array_elements(p_guests) loop
    if g.removed @> jsonb_build_array(pick)
       or not exists (select 1 from jsonb_array_elements(g.guests) x where x ->> 'id' = pick) then
      raise exception 'guest not in this session' using errcode = '22023';
    end if;
  end loop;
  if exists (select 1 from public.frame_game_players(lobby.kind, p_state) p
             where not (p_family_players ? p) and not (p_guests ? p)) then
    raise exception 'the players are not the ones selected' using errcode = '22023';
  end if;
  for entry in select value from jsonb_array_elements(g.guests) loop
    if p_guests @> jsonb_build_array(entry ->> 'id') then
      names := names || jsonb_build_object(entry ->> 'id', entry ->> 'name');
    elsif not (g.removed @> jsonb_build_array(entry ->> 'id')) then
      g.removed := g.removed || jsonb_build_array(entry ->> 'id');
    end if;
  end loop;
  update public.frame_guest_games set status = 'playing', started_at = now(),
    family_players = p_family_players, removed = g.removed where id = p_id;
  update public.frame_games set state = (p_state - 'lobby' - 'invites' - 'host_user') || jsonb_build_object(
      'startedBy', lobby.state ->> 'startedBy', 'guest_session_id', p_id, 'player_names', names, 'host_person', g.host_person),
    rev = rev + 1, updated_at = now()
    where id = g.game_id;
  perform realtime.send(jsonb_build_object('status', 'playing', 'game_id', g.game_id, 'removed', g.removed),
    'lobby', 'guest-session:' || p_id::text, false);
  return g.game_id;
end $$;

-- Cancel from the guest side of it (the server, with the host secret): the session and its waiting game end.
create or replace function public.frame_guest_cancel(p_id uuid, p_host_hash text)
returns boolean language plpgsql security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  update public.frame_guest_games set status = 'cancelled', ended_at = now()
    where id = p_id and host_hash = p_host_hash and status = 'lobby' returning * into g;
  if not found then return false; end if;
  update public.frame_games set active = false, updated_at = now() where id = g.game_id and active;
  perform realtime.send(jsonb_build_object('status', 'cancelled'), 'lobby', 'guest-session:' || p_id::text, false);
  return true;
end $$;

-- 00280's trigger, plus: a waiting game made inactive (Cancel, or ended from a menu) cancels its guest session.
create or replace function public.frame_guest_game_changed() returns trigger
language plpgsql security definer set search_path = public as $$
declare sid_text text := new.state ->> 'guest_session_id';
declare sid uuid;
declare n int;
begin
  if sid_text is null or sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return new;
  end if;
  sid := sid_text::uuid;
  perform realtime.send(jsonb_build_object('rev', new.rev, 'active', new.active), 'game', 'guest-session:' || sid, false);
  if not new.active or coalesce(new.state ->> 'winner', '') <> '' or new.state -> 'ended' = 'true'::jsonb then
    update public.frame_guest_games set status = 'ended', ended_at = now() where id = sid and status = 'playing';
  end if;
  if not new.active then
    update public.frame_guest_games set status = 'cancelled', ended_at = now() where id = sid and status = 'lobby';
    get diagnostics n = row_count;
    if n > 0 then perform realtime.send(jsonb_build_object('status', 'cancelled'), 'lobby', 'guest-session:' || sid, false); end if;
  end if;
  return new;
end $$;
