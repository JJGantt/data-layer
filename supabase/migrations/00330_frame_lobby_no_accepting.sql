-- Family players picked on the Players list play without accepting (Non-Local Frame docs/games.md § Starting a game):
-- the host's selection is final, and Go starts the game with everyone picked. Only guests still have to join. The
-- waiting game's `invites` keeps who the host picked, each `invited`; nothing answers them any more.

-- Who a game's first state may hold: the host's own (a frame) or the host (a phone), and everyone the host picked.
create or replace function public.frame_lobby_family(p_state jsonb) returns jsonb
language sql immutable as $$
  select (case when coalesce(p_state ->> 'host_person', '') = '' then coalesce(p_state -> 'host_players', '[]'::jsonb)
               else jsonb_build_array(p_state ->> 'host') end)
    || coalesce((select jsonb_agg(key order by key) from jsonb_each(p_state -> 'invites')), '[]'::jsonb)
$$;

drop function public.frame_lobby_answer(uuid, text, boolean);
