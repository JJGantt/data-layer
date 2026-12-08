-- Non-Local Frame: the host of a waiting game is a player, not a device (non-local-frame docs/games.md § Starting a
-- game). Any sign-in that plays as the host may invite, start and cancel: the sign-in that opened it, a phone signed in
-- as the host person, a frame of the host household (a game a frame opened), and the emulator, which plays as every
-- household and person. A game opened on Jared's phone can be started from the emulator playing as Jared, and the
-- other way round.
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
          or (host_person = '' and me = '' and exists (select 1 from public.frame_households
                                                       where user_id = auth.uid() and household = g.state ->> 'host'))) then
    raise exception 'only the host' using errcode = '42501';
  end if;
  return g;
end $$;
revoke all on function public.frame_lobby_hosted(uuid) from public, anon, authenticated;
