-- The frames' past games (non-local-frame docs/games.md § History): every game played to its end, newest first, for the
-- History list and its stats. A game ended before it was finished is not one. The state is cut to what the list reads:
-- the drawing chain game without the judge's reasons (scores.runs), a Codenames game without its board. A game opened
-- from the list is read whole from frame_games.
create or replace function public.frame_games_past()
returns table (id uuid, kind text, state jsonb, created_at timestamptz)
language sql stable security invoker set search_path = public as $$
  select g.id, g.kind,
    case g.kind
      when 'telephone' then (g.state - 'judging' - 'order' - 'plan') || jsonb_build_object('scores', coalesce(
        (select jsonb_object_agg(s.key, jsonb_build_object('score', s.value -> 'score'))
           from jsonb_each(case when jsonb_typeof(g.state -> 'scores') = 'object' then g.state -> 'scores' else '{}' end) s), '{}'))
      when 'clue' then g.state - 'words' - 'key' - 'revealed' - 'log' - 'votes' - 'photos'
      else g.state end,
    g.created_at
  from public.frame_games g
  where coalesce(g.state ->> 'lobby', '') <> 'true'
    and (coalesce(g.state ->> 'winner', '') <> ''
         or (g.kind = 'telephone' and g.state ? 'players' and g.state ? 'done' and public.frame_tele_finished(g.state)))
  order by g.created_at desc;
$$;
revoke all on function public.frame_games_past() from public, anon;
grant execute on function public.frame_games_past() to authenticated;
