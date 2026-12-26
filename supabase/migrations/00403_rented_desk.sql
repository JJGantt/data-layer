-- The rented Mac as a session machine (voice-pipeline rented-desk/README.md, README § Service logins). Its hosting
-- company has admin on it, so its login (`rented-desk`) is written as if whoever holds it is trying to get
-- further: it has no grant on desk_commands, desk_sessions or worker_presence, and reaches them only through the
-- functions below, each of which touches rows of that machine and nothing else.
--
-- app_settings.rented_desk is the switch, writable only with the service key: 'off' (nothing can be sent there, and
-- the host gets nothing), 'test' (a command written by hand is taken; no router sends one), 'on'.

insert into public.app_settings (key, value) values ('rented_desk', 'off') on conflict (key) do nothing;

create or replace function public.rented_desk_mode() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select value from public.app_settings where key = 'rented_desk'), 'off')
$$;
revoke all on function public.rented_desk_mode() from public, anon, authenticated;
grant execute on function public.rented_desk_mode() to service_role;

-- What may be asked of that machine, checked on the row itself so that no sender can get it wrong: work in
-- non-local-frame, never an incident, nothing addressed to another machine's session, no attached pictures (they
-- are fetched with the full key). And a conversation held there is never resumed on another machine: its transcript
-- is text the rented Mac wrote, and would run there with that machine's access.
create or replace function public.rented_desk_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  p jsonb := new.payload;
begin
  if new.kind = 'resume_mirrored' and exists (
       select 1 from public.desk_sessions s
        where s.worker = 'rented-desk' and s.claude_session_id = p ->> 'claude_session_id') then
    raise exception 'a session on the rented Mac does not move to another machine' using errcode = '42501';
  end if;
  if p ->> 'target' is distinct from 'rented' then
    return new;
  end if;
  if public.rented_desk_mode() not in ('test', 'on') then
    raise exception 'the rented Mac is switched off for sessions (app_settings.rented_desk)' using errcode = '42501';
  end if;
  if new.token is null then
    raise exception 'an unsigned command cannot go to the rented Mac' using errcode = '42501';
  end if;
  if p ? 'attachments' then
    raise exception 'attachments cannot go to the rented Mac' using errcode = '42501';
  end if;
  if new.kind = 'open_session' then
    if p ->> 'name' is distinct from 'non-local-frame' then
      raise exception 'the rented Mac takes work in non-local-frame only' using errcode = '42501';
    end if;
    if coalesce(p ->> 'label', '') ~* '^\s*incident' then
      raise exception 'incident work does not go to the rented Mac' using errcode = '42501';
    end if;
    if coalesce(p ->> 'agent', 'claude') <> 'claude' then
      raise exception 'the rented Mac runs Claude sessions only' using errcode = '42501';
    end if;
  elsif new.kind in ('follow_up', 'resume_session', 'interrupt_session', 'end_session', 'rename_session') then
    if not exists (select 1 from public.desk_sessions s where s.id = p ->> 'session' and s.worker = 'rented-desk') then
      raise exception 'that session is not on the rented Mac' using errcode = '42501';
    end if;
  else
    raise exception 'the rented Mac does not take %', new.kind using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.rented_desk_guard() from public, anon, authenticated;
create trigger rented_desk_guard before insert or update of kind, payload on public.desk_commands
  for each row execute function public.rented_desk_guard();

-- The bell: that login can hear no desk_commands row over realtime (it may not select there), so a command for it
-- leaves its id here, which is all the bell says.
create table public.rented_desk_bell (
  command_id uuid primary key references public.desk_commands (id) on delete cascade,
  at timestamptz not null default now()
);
alter table public.rented_desk_bell enable row level security;
revoke all on public.rented_desk_bell from anon, authenticated;
grant select on public.rented_desk_bell to authenticated;
create policy svc_rented_desk_bell on public.rented_desk_bell for select to authenticated
  using (public.is_service('rented-desk'));
alter publication supabase_realtime add table public.rented_desk_bell;

create or replace function public.rented_desk_ring() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.rented_desk_bell (command_id) values (new.id) on conflict do nothing;
  return null;
end $$;
revoke all on function public.rented_desk_ring() from public, anon, authenticated;
create trigger rented_desk_ring after insert on public.desk_commands
  for each row when (new.payload ->> 'target' = 'rented') execute function public.rented_desk_ring();

create or replace function public.rented_desk_only() returns void
language plpgsql stable set search_path = '' as $$
begin
  if not public.is_service('rented-desk') then
    raise exception 'permission denied: only the rented Mac''s own login' using errcode = '42501';
  end if;
end $$;

-- Take every command waiting for this machine. The host checks each one's signature before acting on it.
create or replace function public.rented_desk_claim()
returns table (id uuid, kind text, payload jsonb, token text, created timestamptz)
language plpgsql security definer set search_path = '' as $$
begin
  perform public.rented_desk_only();
  if public.rented_desk_mode() not in ('test', 'on') then return; end if;
  return query
    update public.desk_commands c
       set status = 'running', claimed_by = 'rented-desk', updated = now()
     where c.status = 'pending' and c.payload ->> 'target' = 'rented'
    returning c.id, c.kind, c.payload, c.token, c.created;
end $$;

-- Say how one ended. Only a command this machine took and has not answered. A verdict shaped like a hand-off would
-- send its sender after a command on another machine, so every verdict from here opens with the machine's name.
create or replace function public.rented_desk_finish(p_id uuid, p_ok boolean, p_detail text)
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform public.rented_desk_only();
  update public.desk_commands c
     set status = case when p_ok then 'done' else 'error' end,
         detail = 'rented Mac: ' || left(coalesce(p_detail, ''), 480), updated = now()
   where c.id = p_id and c.status = 'running' and c.claimed_by = 'rented-desk' and c.payload ->> 'target' = 'rented';
  return found;
end $$;

-- Publish a session. `p_session` is the open_session command that started it, and is also its conversation id, so the
-- host never names a conversation. The label, prompt and model come from that command, and the words a reply answers
-- from the command that carried them (`p_answers`): the host supplies only the reply. Times are this server's.
create or replace function public.rented_desk_session(
  p_session uuid, p_resident boolean, p_working boolean, p_answers uuid default null, p_reply text default null)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  c public.desk_commands;
  said text;
  row_id text := 'hub-non-local-frame-' || p_session::text;
begin
  perform public.rented_desk_only();
  select * into c from public.desk_commands d
   where d.id = p_session and d.kind = 'open_session' and d.claimed_by = 'rented-desk' and d.payload ->> 'target' = 'rented';
  if not found then
    -- The command log is swept after 30 days; a session it opened can be older, and keeps its row.
    if not exists (select 1 from public.desk_sessions s where s.id = row_id and s.worker = 'rented-desk') then
      raise exception 'no session of the rented Mac by that id' using errcode = '42501';
    end if;
  else
    insert into public.desk_sessions (id, worker, repo, status, agent, origin, claude_session_id, command_id, label, prompt, model, active_at)
    values (row_id, 'rented-desk', 'non-local-frame', 'resident', 'claude', 'dispatched', p_session::text, p_session::text,
            left(c.payload ->> 'label', 60), left(c.payload ->> 'prompt', 500),
            case when c.payload ->> 'model' in ('opus', 'sonnet', 'haiku', 'fable') then c.payload ->> 'model' end, now())
    on conflict (id) do nothing;
  end if;
  if p_answers is not null then
    select left(d.payload ->> 'prompt', 20000) into said from public.desk_commands d
     where d.id = p_answers and d.claimed_by = 'rented-desk' and d.payload ->> 'target' = 'rented'
       and (d.id = p_session or d.payload ->> 'session' = row_id);
  end if;
  update public.desk_sessions s
     set status = case when p_resident then 'resident' else 'evicted' end,
         ended = case when p_resident then null else coalesce(s.ended, now()) end,
         working = p_resident and p_working,
         active_at = case when p_reply is not null or (p_resident and p_working) is distinct from s.working then now() else s.active_at end,
         last_reply = case when p_reply is not null then left(p_reply, 20000) else s.last_reply end,
         last_prompt = case when p_reply is not null then said else s.last_prompt end,
         reply_at = case when p_reply is not null then now() else s.reply_at end,
         last_seen = now()
   where s.id = row_id and s.worker = 'rented-desk';
  return found;
end $$;

-- What this machine holds, for a host that has just started.
create or replace function public.rented_desk_sessions()
returns table (session uuid, resident boolean, working boolean, model text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.rented_desk_only();
  return query select s.claude_session_id::uuid, s.status = 'resident', s.working, s.model
    from public.desk_sessions s where s.worker = 'rented-desk' and s.status in ('resident', 'evicted');
end $$;

create or replace function public.rented_desk_beat(p_sessions int, p_mem_pct int default null)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.rented_desk_only();
  insert into public.worker_presence (worker, last_seen, info)
  values ('rented-desk', now(), jsonb_build_object('host', 'mac-rented', 'sessions', p_sessions, 'mem_pct', p_mem_pct, 'codex', false))
  on conflict (worker) do update set last_seen = excluded.last_seen, info = excluded.info;
end $$;

do $$
declare f text;
begin
  foreach f in array array['rented_desk_only()', 'rented_desk_claim()', 'rented_desk_finish(uuid, boolean, text)',
      'rented_desk_session(uuid, boolean, boolean, uuid, text)', 'rented_desk_sessions()', 'rented_desk_beat(int, int)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- What a session there made, as a git bundle, for bin/take-rented in non-local-frame to fetch, check and push from a
-- machine that is not the rented Mac (its GitHub key can only read). It can add a file and neither read, replace nor
-- delete one.
insert into storage.buckets (id, name, public, file_size_limit)
values ('rented-desk', 'rented-desk', false, 26214400) on conflict (id) do nothing;
create policy svc_rented_desk_add on storage.objects for insert to authenticated
  with check (bucket_id = 'rented-desk' and public.is_service('rented-desk'));
