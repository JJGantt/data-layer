-- Non-Local Frame: the back end chooses every slot's photo (non-local-frame docs/software.md § The back end chooses
-- the photo). Each minute pg_cron runs frame_slot_tick, which, at a slot boundary, writes the slot's photo to
-- frame_display as kind 'slot' with the slot's end in expires_at. Every frame and phone shows that guid, on its realtime
-- write, and computes a pick itself only while the back end has written none for a while (and reports that it did).
-- The rules are frame/slideshow.py's (library_pick, holiday_pick) and frame/cloud.py's holiday row
-- (_build_holiday_photos), over the photos the database has, on the database's clock.

alter table public.frame_display drop constraint frame_display_kind_check;
alter table public.frame_display add constraint frame_display_kind_check
  check (kind in ('arrival', 'swipe', 'resume', 'release', 'slot'));

-- 32-bit FNV-1a of a text's UTF-8 bytes (frame/slideshow.py _fnv1a).
create or replace function public.frame_fnv1a(t text) returns bigint
language plpgsql immutable as $$
declare
  h bigint := 2166136261;
  b bytea := convert_to(t, 'UTF8');
  i integer;
begin
  for i in 0 .. length(b) - 1 loop
    h := ((h # get_byte(b, i)) * 16777619) & 4294967295;
  end loop;
  return h;
end $$;

-- slideshow.library_pick: rounds of one slot per guid, each round in the order of fnv1a('<round>:<guid>'), ties by guid.
create or replace function public.frame_library_pick(guids text[], slot bigint) returns text
language sql immutable as $$
  with g as (select distinct x from unnest(guids) x where coalesce(x, '') <> ''),
       n as (select count(*) c from g)
  select x from g, n
   where n.c > 0
   order by public.frame_fnv1a(((slot / n.c)::text) || ':' || x), x collate "C"
   offset (select case when c > 0 then slot % c else 0 end from n) limit 1
$$;

-- The photo the frames show at `at`: {guid, slot, slot_s, holiday} (holiday the name whose row plays, or null for the
-- library). guid is the one the frames' row carries: a photo sent today plays under its own guid, its versions too.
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
  real_d := (at at time zone 'America/New_York')::date;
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
               and ((x.sent_at at time zone 'America/New_York')::date = d
                    or (c.fake_date is not null and (x.sent_at at time zone 'America/New_York')::date = real_d))) m;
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

-- A swipe or a release stands for the rest of the slot, on the database's clock and the slots in use.
create or replace function public.frame_display_slot() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  p record;
begin
  if new.kind in ('swipe', 'release') then
    select * into p from frame_slot_pick(now());
    new.slot := p.slot;
    new.expires_at := to_timestamp((p.slot + 1) * p.slot_s);
  end if;
  return new;
end $$;
create trigger frame_display_zslot
before insert or update on public.frame_display
for each row execute function public.frame_display_slot();

-- Write the slot's photo, unless an arrival is held, the slot already has its photo (this pick, a swipe or a
-- release), or `force` (the display mode or the date changed) says to write it again.
create or replace function public.frame_slot_tick(force boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare
  p   record;
  cur frame_display;
begin
  select * into p from frame_slot_pick(now());
  if p.guid is null then
    return;
  end if;
  select * into cur from frame_display where id;
  if found and cur.kind in ('arrival', 'resume') and cur.expires_at > now() then
    return;
  end if;
  if found and not force and cur.kind in ('slot', 'swipe', 'release') and cur.slot = p.slot
     and cur.expires_at > now() then
    return;
  end if;
  if found and cur.kind = 'slot' and cur.slot = p.slot and cur.guid = p.guid then
    return;
  end if;
  insert into frame_display (id, guid, kind, slot, expires_at, updated_by)
  values (true, p.guid, 'slot', p.slot, to_timestamp((p.slot + 1) * p.slot_s), frame_backend_id())
  on conflict (id) do update
    set guid = excluded.guid, kind = excluded.kind, slot = excluded.slot, expires_at = excluded.expires_at,
        updated_by = excluded.updated_by;
end $$;

-- A change of display mode (holiday review), of the date or of the slot lengths moves the slot's photo at once.
create or replace function public.frame_display_mode_tick() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if pg_trigger_depth() = 1 then
    perform frame_slot_tick(true);
  end if;
  return null;
end $$;
create trigger frame_display_mode_tick
after update of mode, holiday on public.frame_display
for each row when (old.mode is distinct from new.mode or old.holiday is distinct from new.holiday)
execute function public.frame_display_mode_tick();
create trigger frame_clock_tick
after update of fake_date, slot_s, holiday_slot_s on public.frame_clock
for each row execute function public.frame_display_mode_tick();

-- The database's clock, for a device to set its slots by (the phone page; a frame reads the HTTP Date header).
create or replace function public.frame_now() returns double precision
language sql stable as $$ select extract(epoch from clock_timestamp()) * 1000 $$;

revoke all on function public.frame_slot_tick(boolean) from public, anon, authenticated;
revoke all on function public.frame_display_slot() from public, anon, authenticated;
revoke all on function public.frame_display_mode_tick() from public, anon, authenticated;
revoke all on function public.frame_slot_pick(timestamptz) from public, anon;
grant execute on function public.frame_now() to authenticated;

select cron.schedule('frame-slot-tick', '* * * * *', $$ select public.frame_slot_tick() $$);
select public.frame_slot_tick();
