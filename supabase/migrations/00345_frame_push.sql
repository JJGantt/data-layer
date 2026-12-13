-- Non-Local Frame notifications on the companion app (non-local-frame docs/games.md § Notifications): a push to a
-- person's phone when a game they play in starts, when it becomes their turn, and to an app guest when they are invited.
--
-- Every change to a game is queued in frame_push_outbox, with the state before and after, and wakes the game server
-- (non-local-frame web/push.py), which claims the queued rows, works out with the games' own rules who is told what
-- (games.js gameNotice), and sends the pushes through Apple. The server is a Fly app that sleeps when idle; the wake is
-- an HTTP request from here, which starts it. A wake that does not arrive leaves the row queued, and the cron job below
-- wakes the server again for any row still queued after a minute (the server reports each row it finds that late).

-- The devices to notify: one row per APNs device token, the person or guest it belongs to (`recipient`: a person id
-- p-<name>, or app-guest:<uuid> for a guest in the app), and the APNs environment its build registered in.
-- Written and read only by the game server (the service key).
create table public.frame_push_devices (
  token      text primary key check (token ~ '^[0-9a-f]{32,200}$'),
  recipient  text not null check (recipient ~ '^(p-[a-z]+|app-guest:[0-9a-f-]{36})$'),
  user_id    uuid references auth.users (id) on delete cascade,
  env        text not null check (env in ('sandbox', 'production')),
  app        text not null default 'phone' check (app in ('phone', 'watch')),
  updated_at timestamptz not null default now()
);
create index frame_push_devices_recipient on public.frame_push_devices (recipient);
alter table public.frame_push_devices enable row level security;
revoke all on public.frame_push_devices from anon, authenticated;

-- The queue. A game change carries kind, prev (null for a new game) and next; a notice addressed to one recipient
-- directly (an app guest invited from the server) carries recipient and notice instead.
create table public.frame_push_outbox (
  id         bigint generated always as identity primary key,
  game_id    uuid,
  kind       text,
  prev       jsonb,
  next       jsonb,
  recipient  text,
  notice     text check (notice is null or notice in ('invite', 'start', 'turn')),
  created_at timestamptz not null default now(),
  claimed_by text,
  claimed_at timestamptz,
  done_at    timestamptz,
  result     text
);
create index frame_push_outbox_open on public.frame_push_outbox (id) where done_at is null;
alter table public.frame_push_outbox enable row level security;
revoke all on public.frame_push_outbox from anon, authenticated;

-- Wakes the game server to drain the queue. pg_net sends it once the transaction has committed.
create or replace function public.frame_push_wake(p_from text default 'change') returns void
language plpgsql security definer set search_path = public as $$
begin
  perform net.http_post(
    url := 'https://non-local-frame-emulator.fly.dev/push/wake',
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body := jsonb_build_object('from', p_from));
end $$;
revoke all on function public.frame_push_wake(text) from public, anon, authenticated;

create or replace function public.frame_push_queue() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.state is not distinct from old.state then return null; end if;
  if not new.active then return null; end if;
  insert into public.frame_push_outbox (game_id, kind, prev, next)
  values (new.id, new.kind, case when tg_op = 'UPDATE' then old.state end, new.state);
  perform public.frame_push_wake('change');
  return null;
end $$;
revoke all on function public.frame_push_queue() from public, anon, authenticated;
create trigger frame_games_push after insert or update on public.frame_games
  for each row execute function public.frame_push_queue();

-- The server's claim on the queued rows: each row once, to whichever worker claims it first. A row claimed more than
-- two minutes ago and never finished (the worker died on it) is claimable again.
create or replace function public.frame_push_claim(p_worker text, p_limit integer default 20)
returns setof public.frame_push_outbox language sql security definer set search_path = public as $$
  update public.frame_push_outbox o set claimed_by = p_worker, claimed_at = now()
  where o.id in (select id from public.frame_push_outbox
                 where done_at is null and (claimed_by is null or claimed_at < now() - interval '2 minutes')
                 order by id limit p_limit for update skip locked)
  returning o.*;
$$;
revoke all on function public.frame_push_claim(text, integer) from public, anon, authenticated;
grant execute on function public.frame_push_claim(text, integer) to service_role;

-- The net under the wake: any row still queued a minute after it was written wakes the server again. Finished rows
-- are kept a week, for looking back at what was sent.
select cron.schedule('frame-push-backstop', '*/2 * * * *', $$
  select public.frame_push_wake('backstop')
  where exists (select 1 from public.frame_push_outbox where done_at is null and created_at < now() - interval '1 minute')
$$);
select cron.schedule('frame-push-trim', '23 4 * * *', $$
  delete from public.frame_push_outbox where done_at < now() - interval '7 days'
$$);
