-- Non-Local Frame: Codenames' teams as the host picks them (non-local-frame docs/games.md § Picking teams). A waiting
-- game keeps `teams_pick`, {random: boolean, sides: {player id: "a" | "b"}}: random on deals the players into two
-- teams at Go; off, each plays on the side the host gave them. Only the host may change it, as for the invitations.
create or replace function public.frame_lobby_teams(p_id uuid, p_pick jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; s record;
begin
  g := public.frame_lobby_hosted(p_id);
  if jsonb_typeof(p_pick) is distinct from 'object' or jsonb_typeof(p_pick -> 'random') is distinct from 'boolean'
     or jsonb_typeof(coalesce(p_pick -> 'sides', '{}'::jsonb)) is distinct from 'object' then
    raise exception 'invalid teams' using errcode = '22023';
  end if;
  for s in select key, value from jsonb_each(coalesce(p_pick -> 'sides', '{}'::jsonb)) loop
    if s.value not in ('"a"'::jsonb, '"b"'::jsonb) or length(s.key) > 80 then
      raise exception 'invalid teams' using errcode = '22023';
    end if;
  end loop;
  p_pick := jsonb_build_object('random', p_pick -> 'random', 'sides', coalesce(p_pick -> 'sides', '{}'::jsonb));
  update public.frame_games set state = state || jsonb_build_object('teams_pick', p_pick),
    rev = rev + 1, updated_at = now() where id = p_id;
  return p_pick;
end $$;
revoke all on function public.frame_lobby_teams(uuid, jsonb) from public, anon;
grant execute on function public.frame_lobby_teams(uuid, jsonb) to authenticated;
