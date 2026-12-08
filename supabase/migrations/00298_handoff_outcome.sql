-- The outcome that ends a handoff's step, named by the session that asked (request_handoff `done_when`,
-- `done_url`). The handoff agent checks it each time his input pauses (src/handoffOutcome.ts) and wakes
-- the session only once it shows.
alter table public.handoffs add column if not exists done_when text;
alter table public.handoffs add column if not exists done_url  text;
