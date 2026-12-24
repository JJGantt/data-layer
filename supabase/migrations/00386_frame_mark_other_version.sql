-- Non-Local Frame: a mark on the other picture of the photo held (its version, or the photo itself) moves the hold to that
-- picture on every device; only a mark on another photo is refused while one is held.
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
  if live and cur.pinned_until > now() and coalesce(src, picture) is distinct from
     coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = cur.version), cur.version) then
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
