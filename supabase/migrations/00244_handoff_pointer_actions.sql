-- drive_screen does everything a mouse and keyboard can: scroll, hover and drag join tap, and a tap can be a
-- double or right click with modifiers held. Those details ride in `params` (handoff.ts actionRow):
--   tap     {button: 'right'?, clicks: 2?, modifiers: ['cmd', ...]?}
--   scroll  {direction: 'up'|'down'|'left'|'right', amount: screens}
--   drag    {x2, y2}: where it lets go, fractions of the same screenshot as x, y
-- `key` is any key or combination ('down', 'cmd+a'); handoff.normalizeKey decides what is valid, so the
-- column no longer lists the four keys it started with.
alter table public.handoff_actions add column if not exists params jsonb;

alter table public.handoff_actions drop constraint if exists handoff_actions_kind_check;
alter table public.handoff_actions add constraint handoff_actions_kind_check
  check (kind in ('tap', 'hover', 'scroll', 'drag', 'text', 'key', 'refresh', 'view', 'done', 'cancel'));

alter table public.handoff_actions drop constraint if exists handoff_actions_key_check;
