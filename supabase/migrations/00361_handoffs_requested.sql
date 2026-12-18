-- A drive Jared asked for on his screen opens at once, even while he is using the Mac (handoff.ts inUseRefusal).
alter table public.handoffs add column if not exists requested boolean not null default false;
