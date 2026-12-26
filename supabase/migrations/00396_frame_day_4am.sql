-- The frames' photo day turns at 4:00 AM Eastern, not midnight, so a late evening stays on its own day
-- (non-local-frame docs/software.md § Time zones). frame_day() is the one place the database answers it; the functions
-- below are as they were but for asking it.

create or replace function public.frame_day(at timestamptz) returns date
language sql stable set search_path = public as $$
  select ((at at time zone 'America/New_York') - interval '4 hours')::date
$$;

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
  d := coalesce(c.fake_date, public.frame_day(at));
  name := case when extract(month from d) = 12 and extract(day from d) = 25 then 'Christmas' else to_char(d, 'MM-DD') end;
  slot_ms := (case when exists (select 1 from public.frame_holiday_media h where h.holiday = name and h.status = 'ready')
                   then c.holiday_slot_s else c.slot_s end)::numeric * 1000;
  end_ms := floor(extract(epoch from at) * 1000) + c.arrival_hold_s::numeric * 1000;
  return to_timestamp(ceil(end_ms / slot_ms) * slot_ms / 1000);
end $$;

create or replace function public.frame_slot_pick(at timestamptz default now())
returns table (guid text, slot bigint, slot_s integer, holiday text)
language plpgsql stable security definer set search_path = public as $$
declare
  c        frame_clock;
  disp     frame_display;
  d        date;
  real_d   date;
  name     text;
  len      integer;
  s        bigint;
  ord      frame_holiday_order;
  todays   text[];
  present  text[];
  seq      text[];
  pick     text;
begin
  select * into c from frame_clock where id;
  select * into disp from frame_display where id;
  real_d := public.frame_day(at);
  d := coalesce(c.fake_date, real_d);
  if disp.mode = 'holiday' and not (extract(month from d) = 12 and extract(day from d) = 25) then
    name := coalesce(disp.holiday, 'holiday');
  else
    name := case when extract(month from d) = 12 and extract(day from d) = 25 then 'Christmas' else to_char(d, 'MM-DD') end;
  end if;

  if exists (select 1 from frame_holiday_media h where h.holiday = name and h.status = 'ready') then
    len := c.holiday_slot_s;
    s := floor(extract(epoch from at) / len);
    -- The photos sent today (the frames' date; with a fake date, the real today too), messages oldest first and each
    -- in the order it was sent (slideshow.oldest_first).
    select array_agg(m.attachment_guid order by m.msg_sent, m.msg_key, m.claimed_at nulls first, m.attachment_guid)
      into todays
      from (select x.attachment_guid, x.claimed_at,
                   coalesce(x.message_guid, x.attachment_guid) msg_key,
                   min(x.sent_at) over (partition by coalesce(x.message_guid, x.attachment_guid)) msg_sent
              from frame_media x
             where x.status = 'ready' and not coalesce(x.undated, false)
               and (public.frame_day(x.sent_at) = d
                    or (c.fake_date is not null and public.frame_day(x.sent_at) = real_d))) m;
    todays := coalesce(todays, '{}');
    -- The row: the date's versions (not those of a photo sent today), then the photos sent today.
    select coalesce(array_agg(h.guid order by h.created_at, h.guid), '{}') into present
      from frame_holiday_media h
     where h.holiday = name and h.status = 'ready' and not (h.source_guid = any(todays));
    present := present || todays;
    select * into ord from frame_holiday_order o where o.holiday = name;
    if found and ord.slot_s = len and cardinality(ord.guids) > 0 then
      -- The play order, each version of a photo sent today under that photo's guid, passing over what is not in the
      -- row; then the row's entries the order does not name (holiday_pick).
      select coalesce(array_agg(g order by i), '{}') into seq
        from (select case when h.source_guid = any(todays) then h.source_guid else u.g0 end g, u.i
                from unnest(ord.guids) with ordinality u(g0, i)
                left join frame_holiday_media h on h.guid = u.g0) z
       where g = any(present);
      seq := seq || coalesce((select array_agg(p order by k) from unnest(present) with ordinality v(p, k)
                               where not (p = any(seq))), '{}');
      if cardinality(seq) > 0 then
        pick := seq[1 + (((s - ord.start_slot) % cardinality(seq)) + cardinality(seq)) % cardinality(seq)];
      end if;
    end if;
    if pick is null then
      pick := frame_library_pick(present, s);
    end if;
    return query select pick, s, len, name;
    return;
  end if;

  len := c.slot_s;
  s := floor(extract(epoch from at) / len);
  return query select frame_library_pick(
    (select array_agg(x.attachment_guid) from frame_media x where x.status = 'ready'), s), s, len, null::text;
end $$;

create or replace function public.frame_slot_ceil(at timestamptz)
returns timestamptz language plpgsql stable security definer set search_path to 'public' as $$
declare
  c public.frame_clock;
  d date;
  name text;
  slot_ms numeric;
begin
  select * into c from public.frame_clock where id;
  d := coalesce(c.fake_date, public.frame_day(now()));
  name := case when extract(month from d) = 12 and extract(day from d) = 25 then 'Christmas' else to_char(d, 'MM-DD') end;
  slot_ms := (case when exists (select 1 from public.frame_holiday_media h where h.holiday = name and h.status = 'ready')
                   then c.holiday_slot_s else c.slot_s end)::numeric * 1000;
  return to_timestamp(ceil(floor(extract(epoch from at) * 1000) / slot_ms) * slot_ms / 1000);
end $$;

create or replace function public.frame_row_guid(picture text, near text default null)
returns text language plpgsql stable security definer set search_path to 'public' as $$
declare
  c      public.frame_clock;
  name   text;
  src    text;
  real_d date := public.frame_day(now());
  found_guid text;
begin
  select * into c from public.frame_clock where id;
  select h.source_guid into src from public.frame_holiday_media h where h.guid = picture;
  if exists (select 1 from public.frame_media m
              where m.attachment_guid = coalesce(src, picture) and not coalesce(m.undated, false)
                and public.frame_day(m.sent_at) in (coalesce(c.fake_date, real_d), real_d)) then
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
    -- A mark on a new photo holds it the length of its own, whatever kind of mark it is.
    select * into c from public.frame_clock where id;
    pin := now() + make_interval(secs => c.live_mark_hold_s);
    ends := greatest(cur.expires_at, public.frame_slot_ceil(pin));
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
      day_end := ((public.frame_day(now()) + 1)::timestamp + interval '4 hours') at time zone 'America/New_York';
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

