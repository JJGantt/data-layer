-- Non-Local Frame guest games (docs in non-local-frame/docs/games.md).
-- The session link is a capability for one game only. Store hashes of both link secrets, never the secrets.
-- The emulator frame user is the server-side writer; no anonymous policy exposes this table or game state.
create table public.frame_guest_games (
  id             uuid primary key default gen_random_uuid(),
  host_user_id   uuid not null references auth.users (id) on delete cascade,
  kind           text not null check (kind in ('ghost', 'clue', 'telephone')),
  mode           text not null check (mode in ('household', 'individual', 'invite')),
  host_player    text not null,
  host_person    text not null,
  family_players jsonb not null check (jsonb_typeof(family_players) = 'array'),
  invite_hash    text not null,
  host_hash      text not null,
  guests         jsonb not null default '[]'::jsonb check (jsonb_typeof(guests) = 'array'),
  removed        jsonb not null default '[]'::jsonb check (jsonb_typeof(removed) = 'array'),
  status         text not null default 'lobby' check (status in ('lobby', 'playing', 'cancelled', 'ended')),
  game_id        uuid references public.frame_games (id) on delete set null,
  created_at     timestamptz not null default now(),
  started_at     timestamptz,
  ended_at       timestamptz
);
create index frame_guest_games_host on public.frame_guest_games (host_user_id, created_at desc);
create unique index frame_guest_games_invite on public.frame_guest_games (invite_hash);

alter table public.frame_guest_games enable row level security;
revoke all on public.frame_guest_games from anon, authenticated;
grant select, insert, update on public.frame_guest_games to authenticated;
create policy frame_guest_games_frame_read on public.frame_guest_games
  for select to authenticated using (public.is_frame());
create policy frame_guest_games_server_write on public.frame_guest_games
  for all to authenticated using (public.is_frame() and auth.jwt() -> 'app_metadata' ->> 'frame' = 'emulator')
  with check (public.is_frame() and auth.jwt() -> 'app_metadata' ->> 'frame' = 'emulator');

alter publication supabase_realtime add table public.frame_guest_games;

-- A guest link can be sent to a group. Join is an atomic append, so simultaneous guests cannot overwrite each
-- other's names. The table's realtime event is restricted to the host's authenticated socket; guest pages use
-- the capability endpoint and the public broadcast below, which contains no game state.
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

-- Starting is a single write: the game row and the lobby's transition cannot get out of sync.
create or replace function public.frame_guest_start(p_id uuid, p_host_hash text, p_state jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  g public.frame_guest_games%rowtype;
  new_game_id uuid;
  names jsonb := '{}'::jsonb;
  entry jsonb;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  select * into g from public.frame_guest_games where id = p_id for update;
  if not found or g.host_hash <> p_host_hash or g.status <> 'lobby' then
    raise exception 'this game cannot be started' using errcode = '42501';
  end if;
  if not exists (select 1 from jsonb_array_elements(g.guests) x where not (g.removed @> jsonb_build_array(x.value ->> 'id'))) then
    raise exception 'at least one guest must join' using errcode = '22023';
  end if;
  for entry in select value from jsonb_array_elements(g.guests) loop
    if not (g.removed @> jsonb_build_array(entry ->> 'id')) then
      names := names || jsonb_build_object(entry ->> 'id', entry ->> 'name');
    end if;
  end loop;
  insert into public.frame_games (kind, state) values
    (g.kind, p_state || jsonb_build_object('guest_session_id', p_id, 'player_names', names, 'host_person', g.host_person)) returning id into new_game_id;
  update public.frame_guest_games set status = 'playing', game_id = new_game_id, started_at = now() where id = p_id;
  perform realtime.send(jsonb_build_object('status', 'playing', 'game_id', new_game_id), 'lobby', 'guest-session:' || p_id::text, false);
  return new_game_id;
end $$;
revoke all on function public.frame_guest_start(uuid, text, jsonb) from public, anon;
grant execute on function public.frame_guest_start(uuid, text, jsonb) to authenticated;

create or replace function public.frame_guest_cancel(p_id uuid, p_host_hash text)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  update public.frame_guest_games set status = 'cancelled', ended_at = now()
    where id = p_id and host_hash = p_host_hash and status = 'lobby';
  get diagnostics n = row_count;
  if n > 0 then perform realtime.send(jsonb_build_object('status', 'cancelled'), 'lobby', 'guest-session:' || p_id::text, false); end if;
  return n = 1;
end $$;
revoke all on function public.frame_guest_cancel(uuid, text) from public, anon;
grant execute on function public.frame_guest_cancel(uuid, text) to authenticated;

-- Revoke one lobby invitation or remove a joined guest. The guest endpoint checks this list on every access.
create or replace function public.frame_guest_remove(p_id uuid, p_host_hash text, p_guest_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype; game_state jsonb;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  select * into g from public.frame_guest_games where id = p_id and host_hash = p_host_hash for update;
  if not found or g.status not in ('lobby', 'playing') then
    raise exception 'this guest cannot be removed' using errcode = '42501';
  end if;
  if not exists (select 1 from jsonb_array_elements(g.guests) x where x ->> 'id' = p_guest_id) then
    raise exception 'guest not found' using errcode = '22023';
  end if;
  g.removed := g.removed || jsonb_build_array(p_guest_id);
  update public.frame_guest_games set removed = g.removed where id = p_id;
  if g.status = 'playing' and g.game_id is not null then
    select state into game_state from public.frame_games where id = g.game_id and active for update;
    if found and jsonb_typeof(game_state -> 'pending_players') = 'array' then
      game_state := jsonb_set(game_state, '{pending_players}', coalesce((
        select jsonb_agg(value) from jsonb_array_elements(game_state -> 'pending_players') where value #>> '{}' <> p_guest_id
      ), '[]'::jsonb));
      update public.frame_games set state = game_state, rev = rev + 1, updated_at = now() where id = g.game_id;
    end if;
  end if;
  perform realtime.send(jsonb_build_object('status', g.status, 'removed', g.removed), 'lobby', 'guest-session:' || p_id::text, false);
  return jsonb_build_object('removed', g.removed);
end $$;
revoke all on function public.frame_guest_remove(uuid, text, text) from public, anon;
grant execute on function public.frame_guest_remove(uuid, text, text) to authenticated;

-- Guest sockets hear only that a game changed; they fetch a guest-specific snapshot over the capability endpoint.
-- This runs after every write to frame_games, family games included, so it must never raise: a game without a
-- well-formed guest_session_id returns at once.
create or replace function public.frame_guest_game_changed() returns trigger
language plpgsql security definer set search_path = public as $$
declare sid_text text := new.state ->> 'guest_session_id';
declare sid uuid;
begin
  if sid_text is null or sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return new;
  end if;
  sid := sid_text::uuid;
  perform realtime.send(jsonb_build_object('rev', new.rev, 'active', new.active), 'game', 'guest-session:' || sid, false);
  if not new.active or coalesce(new.state ->> 'winner', '') <> '' or new.state -> 'ended' = 'true'::jsonb then
    update public.frame_guest_games set status = 'ended', ended_at = now() where id = sid and status = 'playing';
  end if;
  return new;
end $$;
create trigger frame_guest_game_changed after insert or update of state, rev, active on public.frame_games
for each row execute function public.frame_guest_game_changed();
