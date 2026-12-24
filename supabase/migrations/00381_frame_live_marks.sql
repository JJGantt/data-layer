-- One set of rules for what is live on the frames (non-local-frame docs/software.md § What is live).
-- frame_display carries the exact picture a hold is on: `version`, a frame_media or frame_holiday_media guid, null when
-- the hold is on the message as sent (each device then shows its own version of `guid`); `mark`, whether the hold came
-- from a stroke or a reaction on a picture of the rotation rather than from a new photo; `pinned_until`, how long the
-- version is held (a marked new photo turns into its holiday version once that is past and its hold still runs).
-- frame_reactions.version_guid is the holiday version a reaction was placed on, null for the original.
-- frame_clock.react_hold_s is how long a reaction holds a picture; a stroke holds it draw_hold_s.
-- frame_mark writes the hold of a mark. Nothing calls it yet: the triggers come with the release that follows it (00382).

alter table public.frame_display add column if not exists version text;
alter table public.frame_display add column if not exists mark boolean not null default false;
alter table public.frame_display add column if not exists pinned_until timestamptz;
alter table public.frame_reactions add column if not exists version_guid text;
alter table public.frame_clock add column if not exists react_hold_s integer not null default 300
  check (react_hold_s between 60 and 7200);

-- The next boundary of the slots in use at or after `at`.
create or replace function public.frame_slot_ceil(at timestamptz)
returns timestamptz language plpgsql stable security definer set search_path to 'public' as $$
declare
  c public.frame_clock;
  d date;
  name text;
  slot_ms numeric;
begin
  select * into c from public.frame_clock where id;
  d := coalesce(c.fake_date, (now() at time zone 'America/New_York')::date);
  name := case when extract(month from d) = 12 and extract(day from d) = 25 then 'Christmas' else to_char(d, 'MM-DD') end;
  slot_ms := (case when exists (select 1 from public.frame_holiday_media h where h.holiday = name and h.status = 'ready')
                   then c.holiday_slot_s else c.slot_s end)::numeric * 1000;
  return to_timestamp(ceil(floor(extract(epoch from at) * 1000) / slot_ms) * slot_ms / 1000);
end $$;
revoke all on function public.frame_slot_ceil(timestamptz) from public, anon, authenticated;

-- The guid the picture's slide has on every device's row (frame_slot_pick's row): a photo sent today and every version
-- of it are one slide under the photo's guid; any other version is its own slide; a plain photo with a version in the
-- day's row is that version's slide (`near`, the slide on screen, first), shown as itself where holiday edits are off.
create or replace function public.frame_row_guid(picture text, near text default null)
returns text language plpgsql stable security definer set search_path to 'public' as $$
declare
  c      public.frame_clock;
  name   text;
  src    text;
  real_d date := (now() at time zone 'America/New_York')::date;
  found_guid text;
begin
  select * into c from public.frame_clock where id;
  select h.source_guid into src from public.frame_holiday_media h where h.guid = picture;
  if exists (select 1 from public.frame_media m
              where m.attachment_guid = coalesce(src, picture) and not coalesce(m.undated, false)
                and (m.sent_at at time zone 'America/New_York')::date in (coalesce(c.fake_date, real_d), real_d)) then
    return coalesce(src, picture);
  end if;
  if src is not null then
    return picture;
  end if;
  select p.holiday into name from public.frame_slot_pick(now()) p;
  if name is null then
    return picture;
  end if;
  select h.guid into found_guid from public.frame_holiday_media h
   where h.holiday = name and h.status = 'ready' and h.source_guid = picture
   order by (h.guid is not distinct from near) desc, h.created_at, h.guid limit 1;
  return coalesce(found_guid, picture);
end $$;
revoke all on function public.frame_row_guid(text, text) from public, anon, authenticated;

-- What this database writes to frame_display is the back end's, whoever's write set it off (a stroke is a device's),
-- so every device follows it, the one that made the mark included.
create or replace function public.frame_display_stamp()
returns trigger language plpgsql as $$
begin
  new.updated_by := case when current_setting('frame.mark', true) = '1' then public.frame_backend_id()
                         else coalesce(auth.uid(), new.updated_by) end;
  new.updated_at := now();
  return new;
end $$;

create or replace function public.frame_display_hold()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare
  live boolean;
begin
  if current_setting('frame.mark', true) = '1' then
    return new;                        -- frame_mark's own write: its picture and its end stand
  end if;
  live := tg_op = 'UPDATE' and old.kind in ('arrival', 'resume') and old.expires_at > now();
  if new.kind in ('arrival', 'resume') then
    if live and public.frame_same_message(old.guid, new.guid) then
      new.expires_at := old.expires_at;
      new.version := old.version; new.mark := old.mark; new.pinned_until := old.pinned_until;
      if old.pinned_until > now() then
        new.guid := old.guid; new.kind := old.kind;      -- a mark holds this very picture
      end if;
      return new;
    end if;
    -- A live hold is only ever replaced by a new photo: a resume of another picture, or an arrival a device announces
    -- late, over a mark's hold leaves it.
    if live and (new.kind = 'resume' or (old.mark and not exists (
         select 1 from public.frame_media m where m.attachment_guid = new.guid
            and coalesce(m.claimed_at, m.sent_at) > now() - interval '10 minutes'))) then
      return old;
    end if;
    new.expires_at := public.frame_hold_until(now());
  end if;
  new.version := null; new.mark := false; new.pinned_until := null;
  return new;
end $$;

-- A mark (a stroke or a reaction) on `picture` holds that very picture on every device for `secs` after it:
--   nothing live: the picture becomes live, to the slot boundary after the mark's time;
--   the same picture live: its hold runs on, never shorter than it was;
--   a new photo live, marked: the picture marked is pinned until the mark's time is up, and the hold runs at least as
--     long; `restart` (a stroke) starts the new photo's own hold over as well;
--   another picture live: nothing, the mark is only stored. The row's lock makes the first of two marks the one that wins.
-- In holiday mode a mark's hold ends with the day, when the row it is on goes.
create or replace function public.frame_mark(picture text, secs integer, restart boolean default false)
returns boolean language plpgsql security definer set search_path to 'public' as $$
declare
  cur   public.frame_display;
  src   text;
  c     public.frame_clock;
  pin   timestamptz := now() + make_interval(secs => secs);
  ends  timestamptz := public.frame_slot_ceil(now() + make_interval(secs => secs));
  day_end timestamptz;
  live  boolean;
  row_guid text;
begin
  select h.source_guid into src from public.frame_holiday_media h where h.guid = picture and h.status = 'ready';
  if src is null and not exists (select 1 from public.frame_media m where m.attachment_guid = picture and m.status = 'ready') then
    return false;
  end if;
  select * into cur from public.frame_display where id for update;
  if not found then
    return false;
  end if;
  live := cur.kind in ('arrival', 'resume') and cur.expires_at > now();
  if live and cur.pinned_until > now() and cur.version is distinct from picture then
    return false;                      -- another picture was marked first
  end if;
  if live and not cur.mark then
    if not public.frame_same_message(cur.guid, coalesce(src, picture)) then
      return false;                    -- a new photo is live
    end if;
    ends := greatest(cur.expires_at, ends);
    if restart then ends := greatest(ends, public.frame_hold_until(now())); end if;
    pin := greatest(pin, cur.pinned_until);
    -- A turn a moment before the hold ends would only be seen as a flicker: the picture stays to the end instead.
    if ends - pin <= interval '60 seconds' then pin := ends; end if;
    row_guid := coalesce(src, picture);
    if not exists (select 1 from public.frame_media m where m.attachment_guid = row_guid) then return false; end if;
  elsif live then
    ends := greatest(cur.expires_at, ends);
    pin := ends;
    row_guid := cur.guid;
  else
    select * into c from public.frame_clock where id;
    if c.fake_date is null and (select p.holiday from public.frame_slot_pick(now()) p) is not null then
      day_end := ((now() at time zone 'America/New_York')::date + 1)::timestamp at time zone 'America/New_York';
      ends := least(ends, day_end);
    end if;
    pin := ends;
    row_guid := public.frame_row_guid(picture, cur.guid);
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display
     set guid = row_guid, kind = 'resume', version = picture, mark = (not live or cur.mark),
         pinned_until = pin, expires_at = ends
   where id;
  perform set_config('frame.mark', '', true);
  return true;
end $$;
revoke all on function public.frame_mark(text, integer, boolean) from public, anon, authenticated;

drop function if exists public.frame_set_slots(integer, integer, integer, text, integer);
create function public.frame_set_slots(normal_s integer, holiday_s integer, hold_s integer default null,
                                       arrivals text default null, draw_hold_s integer default null,
                                       react_hold_s integer default null)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set slot_s = normal_s, holiday_slot_s = holiday_s, arrival_hold_s = coalesce(hold_s, arrival_hold_s),
         arrivals = coalesce(frame_set_slots.arrivals, frame_clock.arrivals),
         draw_hold_s = coalesce(frame_set_slots.draw_hold_s, frame_clock.draw_hold_s),
         react_hold_s = coalesce(frame_set_slots.react_hold_s, frame_clock.react_hold_s),
         updated_at = now(), updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
end $$;
revoke all on function public.frame_set_slots(integer, integer, integer, text, integer, integer) from public, anon;
grant execute on function public.frame_set_slots(integer, integer, integer, text, integer, integer) to authenticated, service_role;

notify pgrst, 'reload schema';
