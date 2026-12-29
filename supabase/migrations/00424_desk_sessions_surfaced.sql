-- An incident session that belongs on Jared's own session list: he answered it, or its agent escalated
-- something only he can decide (health responder `ops escalate`, which writes this column itself).
-- The hub lists such a row under Sessions, still drawn as an incident (status-hub routes/sessions.js).
alter table public.desk_sessions
  add column if not exists surfaced_at timestamptz;

-- Whether a command carries his own words. `via` says how they were captured (data-layer desk.ts `Via`):
-- dictated or typed into a device, or relayed by the orchestrator while it answers one of his voice
-- requests. A session messaging another, a handoff notice and the responder carry none of these.
create or replace function public.desk_command_is_his(p jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(p -> 'via' ->> 'how' in ('dictated', 'typed')
    or (p -> 'via' ->> 'how' = 'orchestrator' and coalesce(p -> 'via' ->> 'request', '') <> ''), false)
$$;

-- Every route his words take ends in a desk_commands row, so this is the one place that sees them all.
create or replace function public.desk_command_surfaces() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.desk_sessions set surfaced_at = now()
    where id = new.payload ->> 'session' and label like 'Incident: %';
  return null;
end $$;
revoke all on function public.desk_command_surfaces() from public, anon, authenticated;
drop trigger if exists desk_command_surfaces on public.desk_commands;
create trigger desk_command_surfaces after insert on public.desk_commands
  for each row when (public.desk_command_is_his(new.payload))
  execute function public.desk_command_surfaces();

-- The ones he has already answered. The watch sent its words with a message id and no `via`.
update public.desk_sessions s set surfaced_at = c.at
  from (select payload ->> 'session' as id, max(created) as at from public.desk_commands
        where kind in ('follow_up', 'resume_session', 'resume_mirrored')
          and (public.desk_command_is_his(payload) or (payload ? 'msg' and not payload ? 'via'))
        group by 1) c
  where s.id = c.id and s.label like 'Incident: %' and s.surfaced_at is null;
