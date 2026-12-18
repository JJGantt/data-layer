-- Non-Local Frame: the arrival hold belongs to the back end (non-local-frame docs/software.md § A message arriving).
-- When the newest message's first photo is ready to show (its quick crop written), the database writes the hold to
-- frame_display itself, so a frame or phone that was off or asleep when it came opens on it, whatever else was on.
-- The hold's end (expires_at) is always the database's: a device's arrival or resume on the message already held
-- keeps it, and one on a new message gets it from frame_hold_until. Devices that are on still play the arrival
-- themselves; they skip the back end's live arrival write and read it only at start and on reconnect.
-- The arrival hold may now be up to 24 hours (a hold left on for a whole day).

-- The back end's writes carry this as updated_by, so every device follows them as another's.
create or replace function public.frame_backend_id() returns uuid
language sql immutable as $$ select '00000000-0000-0000-0000-000000000000'::uuid $$;

do $$
declare c text;
begin
  select conname into c from pg_constraint
   where conrelid = 'public.frame_clock'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%arrival_hold_s%';
  if c is not null then
    execute format('alter table public.frame_clock drop constraint %I', c);
  end if;
end $$;
alter table public.frame_clock add constraint frame_clock_arrival_hold_s_check
  check (arrival_hold_s between 60 and 86400);

-- When a hold starting at `at` lets go: the arrival hold, then on to the next boundary of the slots in use (the
-- holiday slots when the frames' date has ready versions, else the photos'), as frame/slideshow.py hold_wait.
create or replace function public.frame_hold_until(at timestamptz) returns timestamptz
language plpgsql stable security definer set search_path = public as $$
declare
  c public.frame_clock;
  d date;
  name text;
  slot_ms numeric;
  end_ms numeric;
begin
  select * into c from public.frame_clock where id;
  d := coalesce(c.fake_date, (at at time zone 'America/New_York')::date);
  name := case when extract(month from d) = 12 and extract(day from d) = 25 then 'Christmas' else to_char(d, 'MM-DD') end;
  slot_ms := (case when exists (select 1 from public.frame_holiday_media h where h.holiday = name and h.status = 'ready')
                   then c.holiday_slot_s else c.slot_s end)::numeric * 1000;
  end_ms := floor(extract(epoch from at) * 1000) + c.arrival_hold_s::numeric * 1000;
  return to_timestamp(ceil(end_ms / slot_ms) * slot_ms / 1000);
end $$;

-- Whether two photos were sent in one message.
create or replace function public.frame_same_message(a text, b text) returns boolean
language sql stable security definer set search_path = public as $$
  select a = b or exists (
    select 1 from public.frame_media x, public.frame_media y
     where x.attachment_guid = a and y.attachment_guid = b
       and (x.message_guid = y.message_guid or x.sent_at = y.sent_at))
$$;

-- Every arrival or resume written takes its end from the database.
create or replace function public.frame_display_hold() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.kind in ('arrival', 'resume') then
    if tg_op = 'UPDATE' and old.kind in ('arrival', 'resume') and old.expires_at > now()
       and public.frame_same_message(old.guid, new.guid) then
      new.expires_at := old.expires_at;
    else
      new.expires_at := public.frame_hold_until(now());
    end if;
  end if;
  return new;
end $$;
-- Named to run after frame_display_stamp (triggers of one timing fire in name order).
create trigger frame_display_zhold
before insert or update on public.frame_display
for each row execute function public.frame_display_hold();

-- The newest message's first photo ready to show (a photo once its quick crop is written, a video once ready):
-- the hold starts here unless one on the same message is already running.
create or replace function public.frame_media_hold() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  hold_s integer;
  slot_s integer;
  cur public.frame_display;
begin
  if new.status <> 'ready' or new.undated or (coalesce(new.kind, 'photo') = 'photo' and new.fill_box is null) then
    return null;
  end if;
  if tg_op = 'UPDATE' and old.status = 'ready'
     and (coalesce(old.kind, 'photo') <> 'photo' or old.fill_box is not null) then
    return null;                       -- already showable before this write
  end if;
  select c.arrival_hold_s, c.slot_s into hold_s, slot_s from public.frame_clock c where c.id;
  if coalesce(new.claimed_at, new.sent_at) < now() - make_interval(secs => hold_s) then
    return null;                       -- an archive import or a late re-ready: not an arrival
  end if;
  if exists (select 1 from public.frame_media m
              where m.status = 'ready' and not m.undated and m.sent_at > new.sent_at) then
    return null;                       -- not the newest message
  end if;
  select * into cur from public.frame_display where id;
  if found and cur.kind in ('arrival', 'resume') and cur.expires_at > now()
     and public.frame_same_message(cur.guid, new.attachment_guid) then
    return null;
  end if;
  insert into public.frame_display (id, guid, kind, slot, updated_by)
  values (true, new.attachment_guid, 'arrival', floor(extract(epoch from now()) / slot_s), public.frame_backend_id())
  on conflict (id) do update
    set guid = excluded.guid, kind = excluded.kind, slot = excluded.slot, updated_by = excluded.updated_by;
  return null;
end $$;
create trigger frame_media_hold
after insert or update of status, fill_box on public.frame_media
for each row execute function public.frame_media_hold();

revoke all on function public.frame_hold_until(timestamptz) from public, anon;
revoke all on function public.frame_same_message(text, text) from public, anon;
revoke all on function public.frame_display_hold() from public, anon, authenticated;
revoke all on function public.frame_media_hold() from public, anon, authenticated;
