-- THE AGENTS A SESSION STARTED, one row each (status-hub routes/agents.js, docs/SESSIONS.md § Agents). What an
-- agent said and did is a conversation of its own in session_events, under `agent:<id>`; this is the row in its
-- session's conversation it opens from. Written by the hub when an agent starts and when its state changes.
create table if not exists public.session_agents (
  id           text primary key,          -- Claude Code's agent id
  conversation text not null,             -- the session's conversation (claude_session_id, else the desk_sessions row id)
  session      text not null,             -- the desk_sessions row that ran it
  call         text,                      -- the Agent call that started it: the id of that tool event in its parent's list
  parent       text,                      -- the agent that started it, null when the session itself did
  label        text not null,
  state        text not null check (state in ('running', 'done', 'stopped')),
  started      timestamptz,
  ended        timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists session_agents_conversation on public.session_agents (conversation, created_at desc);
alter table public.session_agents enable row level security;
