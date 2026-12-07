-- A game started on a frame locks in no one: the frame's household plays as one, or one or more of its people play
-- on their own, whichever the host picks on the Players list (Non-Local Frame docs/games.md § Starting a game). Those
-- picks are the host's own, never invitations, and are kept on the waiting game as `host_players`: [<player id>], each the
-- host household or one of its people, never both. A game started on a phone keeps its person as the host, with no
-- `host_players`. At Go the players are the host's own (a frame) or the host (a phone), and those who accepted; a frame's
-- game needs at least one of its own.

-- p_own: [{id, household}], the host frame's own picks. Each is of the host's household; the household and its
-- people are never both picked. A phone's waiting game has none.
create or replace function public.frame_lobby_own(p_state jsonb, p_own jsonb) returns jsonb
language plpgsql immutable as $$
declare out jsonb := '[]'::jsonb; e jsonb; pid text; host text := p_state ->> 'host';
begin
  if p_own is null then return coalesce(p_state -> 'host_players', '[]'::jsonb); end if;
  if jsonb_typeof(p_own) <> 'array' then raise exception 'invalid players' using errcode = '22023'; end if;
  if jsonb_array_length(p_own) > 0 and coalesce(p_state ->> 'host_person', '') <> '' then
    raise exception 'invalid players' using errcode = '22023';
  end if;
  for e in select value from jsonb_array_elements(p_own) loop
    pid := e ->> 'id';
    if pid is null or (pid <> host and pid not like 'p-%') or e ->> 'household' is distinct from host or out ? pid then
      raise exception 'invalid players' using errcode = '22023';
    end if;
    out := out || to_jsonb(pid);
  end loop;
  if out ? host and jsonb_array_length(out) > 1 then raise exception 'invalid players' using errcode = '22023'; end if;
  return out;
end $$;

-- Invitations, as 00285, and never to the host frame's own household or its people.
create or replace function public.frame_lobby_invites(p_old jsonb, p_invites jsonb, p_host text, p_frame_host boolean)
returns jsonb language plpgsql immutable as $$
declare e jsonb;
begin
  if p_frame_host and jsonb_typeof(p_invites) = 'array' then
    for e in select value from jsonb_array_elements(p_invites) loop
      if e ->> 'household' = p_host then raise exception 'invalid invitations' using errcode = '22023'; end if;
    end loop;
  end if;
  return public.frame_lobby_invites(p_old, p_invites, p_host);
end $$;

drop function public.frame_lobby_open(text, text, text, text, jsonb, jsonb);
create or replace function public.frame_lobby_open(p_kind text, p_host text, p_started_by text, p_host_person text,
  p_invites jsonb, p_extra jsonb default '{}'::jsonb, p_own jsonb default '[]'::jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare gid uuid; st jsonb; frame_host boolean := coalesce(p_host_person, '') = '';
begin
  if not public.is_frame() then raise exception 'not a frame' using errcode = '42501'; end if;
  if p_kind not in ('ghost', 'clue', 'telephone') or coalesce(p_host, '') = '' or coalesce(p_started_by, '') = '' then
    raise exception 'unsupported game' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('frame_games_one_at_a_time'));
  if exists (select 1 from public.frame_games where active) then
    raise exception 'a game is in progress' using errcode = '23505';
  end if;
  st := coalesce(p_extra, '{}'::jsonb) || jsonb_build_object('lobby', true, 'startedBy', p_started_by, 'host', p_host,
    'host_person', coalesce(p_host_person, ''), 'host_user', auth.uid()::text);
  st := st || jsonb_build_object('invites', public.frame_lobby_invites('{}'::jsonb, p_invites, p_host, frame_host),
    'host_players', public.frame_lobby_own(st, coalesce(p_own, '[]'::jsonb)));
  insert into public.frame_games (kind, state) values (p_kind, st) returning id into gid;
  return gid;
end $$;

-- p_own: the host frame's own picks now (null leaves them as they are).
drop function public.frame_lobby_invite(uuid, jsonb);
create or replace function public.frame_lobby_invite(p_id uuid, p_invites jsonb, p_own jsonb default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; inv jsonb;
begin
  g := public.frame_lobby_hosted(p_id);
  inv := public.frame_lobby_invites(g.state -> 'invites', p_invites, g.state ->> 'host',
    coalesce(g.state ->> 'host_person', '') = '');
  update public.frame_games set state = state || jsonb_build_object('invites', inv, 'host_players', public.frame_lobby_own(state, p_own)),
    rev = rev + 1, updated_at = now() where id = p_id;
  return inv;
end $$;

-- Who a game's first state may hold: the host's own (a frame) or the host (a phone), and every invitation accepted.
create or replace function public.frame_lobby_family(p_state jsonb) returns jsonb
language sql immutable as $$
  select (case when coalesce(p_state ->> 'host_person', '') = '' then coalesce(p_state -> 'host_players', '[]'::jsonb)
               else jsonb_build_array(p_state ->> 'host') end)
    || coalesce((select jsonb_agg(key order by key) from jsonb_each(p_state -> 'invites')
                 where value ->> 'status' = 'accepted'), '[]'::jsonb)
$$;

-- Go, as 00285: the players are the host's own or the host, and those who accepted; at least one of the host's.
create or replace function public.frame_lobby_start(p_id uuid, p_state jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare g public.frame_games%rowtype; fam jsonb; mine jsonb;
begin
  g := public.frame_lobby_hosted(p_id);
  if g.state ? 'guest_session_id' then raise exception 'start it with its guests' using errcode = '22023'; end if;
  fam := public.frame_lobby_family(g.state);
  mine := case when coalesce(g.state ->> 'host_person', '') = '' then coalesce(g.state -> 'host_players', '[]'::jsonb)
               else jsonb_build_array(g.state ->> 'host') end;
  if exists (select 1 from public.frame_game_players(g.kind, p_state) p where not fam ? p)
     or not exists (select 1 from public.frame_game_players(g.kind, p_state) p where mine ? p) then
    raise exception 'the players are not the host and those who accepted' using errcode = '22023';
  end if;
  update public.frame_games set state = (p_state - 'lobby' - 'invites' - 'host_user' - 'host_players')
      || jsonb_build_object('startedBy', g.state ->> 'startedBy', 'host_person', g.state ->> 'host_person'),
    rev = rev + 1, updated_at = now() where id = p_id;
  return p_id;
end $$;

revoke all on function public.frame_lobby_open(text, text, text, text, jsonb, jsonb, jsonb) from public, anon;
revoke all on function public.frame_lobby_invite(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.frame_lobby_open(text, text, text, text, jsonb, jsonb, jsonb) to authenticated;
grant execute on function public.frame_lobby_invite(uuid, jsonb, jsonb) to authenticated;
