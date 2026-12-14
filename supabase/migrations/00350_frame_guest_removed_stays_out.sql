-- Non-Local Frame guest games (non-local-frame docs/games.md § Invited guests): a guest left out at Go, or otherwise
-- removed, stays out of that game. The link still lets a NEW guest join a game under way, so a removed guest who
-- clears their page's stored key and joins again must be told apart from a new one. The game server sends, with every
-- join, a hash of the joining browser (its HttpOnly device cookie, keyed per session with GUEST_LINK_KEY, so the hash
-- is useless anywhere else). Each guest's device hash is kept here, never returned to a host; a join from the device of
-- a removed guest answers {removed: true} and changes nothing, and one from the device of a guest still in the game
-- gives that guest back their own place rather than a second one. An app guest is recognised by their lasting id
-- (00344) the same way. A browser with no cookie (another device, a private window) is indistinguishable from a new
-- guest.
alter table public.frame_guest_games
  add column guest_devices jsonb not null default '{}'::jsonb check (jsonb_typeof(guest_devices) = 'object');

drop function if exists public.frame_guest_join(uuid, text, text, uuid);
create or replace function public.frame_guest_join(p_id uuid, p_invite_hash text, p_name text, p_guest uuid default null,
  p_device text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  g public.frame_guest_games%rowtype;
  guest_id text;
  clean_name text := regexp_replace(btrim(coalesce(p_name, '')), '[[:cntrl:]]', '', 'g');
  game_state jsonb;
  had jsonb;
  had_id text;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  if (p_guest is not null or p_device is not null) and not public.frame_guest_server() then
    raise exception 'not the game server' using errcode = '42501';
  end if;
  select * into g from public.frame_guest_games where id = p_id for update;
  if not found or g.invite_hash <> p_invite_hash or g.status not in ('lobby', 'playing') then
    raise exception 'this game invitation is no longer available' using errcode = '42501';
  end if;
  -- The same guest again: by their app id, else by this browser.
  if p_guest is not null then
    select e into had from jsonb_array_elements(g.guests) e where e ->> 'id' like '%:' || p_guest::text limit 1;
  end if;
  if had is null and p_device is not null then
    select key into had_id from jsonb_each_text(g.guest_devices) where value = p_device limit 1;
    if had_id is not null then
      select e into had from jsonb_array_elements(g.guests) e where e ->> 'id' = had_id limit 1;
    end if;
  end if;
  if had is not null then
    if g.removed @> jsonb_build_array(had ->> 'id') then
      return jsonb_build_object('removed', true);
    end if;
    return jsonb_build_object('guest_id', had ->> 'id', 'name', had ->> 'name', 'guests', g.guests);
  end if;
  if length(clean_name) < 1 or length(clean_name) > 40 then
    raise exception 'name must be 1 to 40 characters' using errcode = '22023';
  end if;
  -- The drawing chain game's plan of who plays which step is fixed at Go, so nobody joins one under way.
  if g.kind = 'telephone' and g.status = 'playing' then
    raise exception 'this game has already started' using errcode = '42501';
  end if;
  guest_id := 'guest:' || clean_name || ':' || coalesce(p_guest, gen_random_uuid())::text;
  g.guests := g.guests || jsonb_build_array(jsonb_build_object('id', guest_id, 'name', clean_name, 'ready', true));
  update public.frame_guest_games set guests = g.guests,
    guest_devices = case when p_device is null then guest_devices else guest_devices || jsonb_build_object(guest_id, p_device) end
    where id = p_id;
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
revoke all on function public.frame_guest_join(uuid, text, text, uuid, text) from public, anon;
grant execute on function public.frame_guest_join(uuid, text, text, uuid, text) to authenticated;

-- The host's read leaves the device hashes out; the guest link's read keeps them for the game server, which answers a
-- removed guest's browser as removed before it asks a name (web/server.py) and sends no hash to any page.
create or replace function public.frame_guest_host_session(p_id uuid, p_host_hash text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare g public.frame_guest_games%rowtype;
begin
  if not public.frame_guest_server() then raise exception 'not the game server' using errcode = '42501'; end if;
  select * into g from public.frame_guest_games where id = p_id and host_hash = p_host_hash;
  if not found then return null; end if;
  return to_jsonb(g) - 'invite_hash' - 'host_hash' - 'guest_devices';
end $$;
