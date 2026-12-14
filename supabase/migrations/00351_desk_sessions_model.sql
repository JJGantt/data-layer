-- The Claude model a session runs, when it was started on one other than the hosts' default (Opus).
-- Null means the default. Every relaunch of the conversation (a resume, a move between machines, an
-- evacuation) reads it from here, so a session started on Fable stays on Fable.
-- The value is passed to `claude --model`, so it is held to the shapes the CLI takes.
alter table public.desk_sessions
  add column if not exists model text
  check (model ~ '^(opus|sonnet|haiku|fable|claude-[a-z0-9.-]+)(\[1m\])?$');
