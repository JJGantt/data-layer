-- Non-Local Frame: what has been on screen, per device (non-local-frame docs/admin.md § What has been on screen).
-- A row each time a frame lands on a different photo (from frame_shown, by trigger) and each time a companion-app
-- page comes to rest on one (frame_log_shown). So Jared can describe a picture and a session finds which it was.
-- Read with the service key only. Kept 30 days.
create table public.frame_shown_log (
  id     bigserial primary key,
  device text not null,
  guid   text not null,
  apart  boolean not null default false,
  at     timestamptz not null default now()
);
create index frame_shown_log_at on public.frame_shown_log (at);
create index frame_shown_log_device_at on public.frame_shown_log (device, at desc);

alter table public.frame_shown_log enable row level security;
revoke all on public.frame_shown_log from anon, authenticated;

create or replace function public.frame_shown_logged() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' or new.guid is distinct from old.guid then
    insert into public.frame_shown_log (device, guid, apart) values (new.frame, new.guid, new.apart);
    delete from public.frame_shown_log where at < now() - interval '30 days';
  end if;
  return new;
end $$;

create trigger frame_shown_log after insert or update on public.frame_shown
  for each row execute function public.frame_shown_logged();

-- A companion-app page (or the emulator): the device is its frame name, else the sign-in's email, else its id.
create or replace function public.frame_log_shown(g text, a boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare d text := coalesce(nullif(auth.jwt() -> 'app_metadata' ->> 'frame', ''),
                           'app:' || coalesce(auth.jwt() ->> 'email', auth.jwt() ->> 'sub', ''));
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  if coalesce(g, '') = '' then return; end if;
  insert into public.frame_shown_log (device, guid, apart) values (d, g, a);
end $$;

revoke all on function public.frame_log_shown(text, boolean) from public, anon;
grant execute on function public.frame_log_shown(text, boolean) to authenticated;
