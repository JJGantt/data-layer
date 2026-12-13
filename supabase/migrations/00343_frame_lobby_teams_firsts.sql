-- Non-Local Frame: Codenames' teams as the host picks them also keep `firsts`, {player id: "a" | "b"}, the side each
-- player was given when picked (non-local-frame games.js pickSide): a tap on a player still on that side moves them
-- to the other, a tap on one already moved drops them.
create or replace function public.frame_lobby_teams(p_id uuid, p_pick jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; s record; k text;
begin
  g := public.frame_lobby_hosted(p_id);
  if jsonb_typeof(p_pick) is distinct from 'object' or jsonb_typeof(p_pick -> 'random') is distinct from 'boolean'
     or jsonb_typeof(coalesce(p_pick -> 'sides', '{}'::jsonb)) is distinct from 'object'
     or jsonb_typeof(coalesce(p_pick -> 'firsts', '{}'::jsonb)) is distinct from 'object' then
    raise exception 'invalid teams' using errcode = '22023';
  end if;
  foreach k in array array['sides', 'firsts'] loop
    for s in select key, value from jsonb_each(coalesce(p_pick -> k, '{}'::jsonb)) loop
      if s.value not in ('"a"'::jsonb, '"b"'::jsonb) or length(s.key) > 80 then
        raise exception 'invalid teams' using errcode = '22023';
      end if;
    end loop;
  end loop;
  p_pick := jsonb_build_object('random', p_pick -> 'random', 'sides', coalesce(p_pick -> 'sides', '{}'::jsonb),
                               'firsts', coalesce(p_pick -> 'firsts', '{}'::jsonb));
  update public.frame_games set state = state || jsonb_build_object('teams_pick', p_pick),
    rev = rev + 1, updated_at = now() where id = p_id;
  return p_pick;
end $$;
revoke all on function public.frame_lobby_teams(uuid, jsonb) from public, anon;
grant execute on function public.frame_lobby_teams(uuid, jsonb) to authenticated;
