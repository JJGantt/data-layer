-- Non-Local Frame guests in the companion app (non-local-frame docs/app-store.md § Guests in the app): a guest who has
-- the app signs in once with Sign in with Apple, verified by the game server, and keeps one id from game to game, so
-- their name and picture (guests/<id>/, docs/games.md § A guest's picture) are not asked again. A guest has no
-- Supabase user: the game server holds them, as it holds every guest.
--
-- frame_app_guests: one row per app guest, its id derived by the server from their Apple account, and the first name
-- they play under. Written only by the server (the service key); readable by the family's sign-ins, whose Players
-- lists show app guests to invite.
create table public.frame_app_guests (
  id         uuid primary key,
  name       text not null check (length(name) between 1 and 40),
  created_at timestamptz not null default now(),
  last_seen  timestamptz not null default now()
);
alter table public.frame_app_guests enable row level security;
revoke all on public.frame_app_guests from anon, authenticated;
grant select on public.frame_app_guests to authenticated;
create policy frame_app_guests_frame_read on public.frame_app_guests
  for select to authenticated using (public.is_frame());

-- frame_guest_join with p_guest: an app guest joins under their own id (guest:<name>:<p_guest>) instead of a new one,
-- and joining a session they are already in answers their place in it instead of adding them twice. Only the game
-- server may name an id, so nobody else can play as an app guest.
drop function if exists public.frame_guest_join(uuid, text, text);
create or replace function public.frame_guest_join(p_id uuid, p_invite_hash text, p_name text, p_guest uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  g public.frame_guest_games%rowtype;
  guest_id text;
  clean_name text := regexp_replace(btrim(coalesce(p_name, '')), '[[:cntrl:]]', '', 'g');
  game_state jsonb;
  had jsonb;
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  if p_guest is not null and not public.frame_guest_server() then
    raise exception 'not the game server' using errcode = '42501';
  end if;
  if length(clean_name) < 1 or length(clean_name) > 40 then
    raise exception 'name must be 1 to 40 characters' using errcode = '22023';
  end if;
  select * into g from public.frame_guest_games where id = p_id for update;
  if not found or g.invite_hash <> p_invite_hash or g.status not in ('lobby', 'playing') then
    raise exception 'this game invitation is no longer available' using errcode = '42501';
  end if;
  if p_guest is not null then
    select e into had from jsonb_array_elements(g.guests) e where e ->> 'id' like '%:' || p_guest::text limit 1;
    if had is not null then
      return jsonb_build_object('guest_id', had ->> 'id', 'name', had ->> 'name', 'guests', g.guests);
    end if;
  end if;
  -- The drawing chain game's plan of who plays which step is fixed at Go, so nobody joins one under way.
  if g.kind = 'telephone' and g.status = 'playing' then
    raise exception 'this game has already started' using errcode = '42501';
  end if;
  guest_id := 'guest:' || clean_name || ':' || coalesce(p_guest, gen_random_uuid())::text;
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
revoke all on function public.frame_guest_join(uuid, text, text, uuid) from public, anon;
grant execute on function public.frame_guest_join(uuid, text, text, uuid) to authenticated;
