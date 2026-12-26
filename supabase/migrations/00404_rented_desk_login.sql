-- The rented Mac's beat carries when its Claude login ends (`info.login_expires_at`), as the other session hosts' do:
-- the routers skip a machine whose date has passed, and claude-login-renew reads it. Null means no login there.
drop function public.rented_desk_beat(int, int);
create function public.rented_desk_beat(p_sessions int, p_mem_pct int default null, p_login_expires_at timestamptz default null)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.rented_desk_only();
  insert into public.worker_presence (worker, last_seen, info)
  values ('rented-desk', now(), jsonb_build_object('host', 'mac-rented', 'sessions', p_sessions, 'mem_pct', p_mem_pct,
    'codex', false, 'login_expires_at', to_char(p_login_expires_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
  on conflict (worker) do update set last_seen = excluded.last_seen, info = excluded.info;
end $$;
revoke all on function public.rented_desk_beat(int, int, timestamptz) from public, anon;
grant execute on function public.rented_desk_beat(int, int, timestamptz) to authenticated;
