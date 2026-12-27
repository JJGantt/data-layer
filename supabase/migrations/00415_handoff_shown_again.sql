-- What a Mac ask put in front, so opening the Mac's live view from it puts the same thing back in front.
-- `tab`: the Chrome tab the session named (its Claude in Chrome tab id). `showing`: what was in front once
-- it was up: {app, title, url, tab, known}, `known` being every Chrome tab open at that moment.
-- The `show` action is him opening the view (status-hub routes/handoffs.js); src/handoffFront.ts reads these.
alter table public.handoffs add column if not exists tab text;
alter table public.handoffs add column if not exists showing jsonb;

alter table public.handoff_actions drop constraint if exists handoff_actions_kind_check;
alter table public.handoff_actions add constraint handoff_actions_kind_check
  check (kind in ('tap', 'hover', 'scroll', 'drag', 'text', 'key', 'refresh', 'view', 'show', 'done', 'cancel'));
