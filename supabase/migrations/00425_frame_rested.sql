-- Non-Local Frame (docs/software.md § The back end chooses the photo, § What is live rule 4):
-- 1. A photo that was live today does not come round again until the next photo day: frame_rested, which
--    frame_slot_pick leaves out.
-- 2. A new photo stays as sent for its whole hold, marked or not, so nothing records whether the thread spoke about it:
--    frame_display.as_sent is written by nothing any more. The column stays, false, for a page opened before this.

-- The photos resting at `at`: sent on its photo day, or drawn on, reacted to or tapped back in the thread on it, whichever
-- of the photo's pictures it was done on.
create or replace function public.frame_rested(at timestamptz default now()) returns text[]
language sql stable security definer set search_path = public as $$
  with day as (select public.frame_day(at) as d, (select fake_date from frame_clock where id) as fake),
  marked as (
    select s.attachment_guid as g from frame_strokes s, day
     where s.created_at > at - interval '26 hours' and public.frame_day(s.created_at) = day.d
    union
    select r.attachment_guid from frame_reactions r, day
     where r.created_at > at - interval '26 hours' and public.frame_day(r.created_at) = day.d)
  select coalesce(array_agg(z.g), '{}') from (
    select m.attachment_guid as g from frame_media m, day
     where not coalesce(m.undated, false) and public.frame_day(m.sent_at) in (day.d, day.fake)
    union
    select coalesce(h.source_guid, marked.g) from marked left join frame_holiday_media h on h.guid = marked.g
    union
    select m.attachment_guid from day, frame_messages t join frame_media m
        on m.attachment_guid = t.attachment_guid or (t.attachment_guid is null and m.message_guid = t.post_guid)
     where t.kind = 'reaction' and t.sent_at > at - interval '26 hours' and public.frame_day(t.sent_at) = day.d) z
$$;
revoke all on function public.frame_rested(timestamptz) from public, anon, authenticated;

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
  rested   text[];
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

  rested := public.frame_rested(at);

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
    -- The date's versions, but for the photos resting. With every one of them resting, the devices' whole row: the
    -- date's versions (not those of a photo sent today), then the photos sent today.
    select coalesce(array_agg(h.guid order by h.created_at, h.guid), '{}') into present
      from frame_holiday_media h
     where h.holiday = name and h.status = 'ready' and not (h.source_guid = any(rested));
    if cardinality(present) = 0 then
      select coalesce(array_agg(h.guid order by h.created_at, h.guid), '{}') into present
        from frame_holiday_media h
       where h.holiday = name and h.status = 'ready' and not (h.source_guid = any(todays));
      present := present || todays;
    end if;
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
    (select coalesce(array_agg(x.attachment_guid) filter (where not (x.attachment_guid = any(rested))),
                     array_agg(x.attachment_guid)) from frame_media x where x.status = 'ready'), s), s, len, null::text;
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
    new.began_at := now();
  end if;
  new.version := null; new.mark := false; new.pinned_until := null;
  return new;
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
    -- A mark on a new photo holds it the length of its own, whatever kind of mark it is, and the picture marked stays
    -- to the hold's end.
    select * into c from public.frame_clock where id;
    ends := greatest(cur.expires_at, public.frame_slot_ceil(now() + make_interval(secs => c.live_mark_hold_s)));
    if restart then ends := greatest(ends, public.frame_hold_until(now())); end if;
    pin := ends;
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

CREATE OR REPLACE FUNCTION public.frame_thread_renew()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  cur   public.frame_display;
  c     public.frame_clock;
  photo public.frame_media;
  ends  timestamptz;
  pin   timestamptz;
  tapped text;
begin
  select * into c from public.frame_clock where id;
  if new.sent_at < now() - make_interval(secs => greatest(c.text_hold_s, c.live_mark_hold_s)) then
    return null;                       -- an old message read late
  end if;
  select * into cur from public.frame_display where id for update;
  if not found then
    return null;
  end if;
  if cur.mark or cur.kind not in ('arrival', 'resume') or cur.expires_at <= now() then
    -- No new photo is live: a tapback brings its photo back, as sent, for a reaction's time. The one it names, else
    -- the first of its message. On the photo a mark already holds, it counts again from itself on the picture held.
    if new.kind = 'reaction' and new.sent_at > now() - make_interval(secs => c.react_hold_s) then
      select m.attachment_guid into tapped from public.frame_media m
       where m.status = 'ready' and (m.attachment_guid = new.attachment_guid
             or (new.attachment_guid is null and m.message_guid = new.post_guid))
       order by m.message_part nulls last, m.attachment_guid limit 1;
      if tapped is not null then
        if cur.mark and cur.expires_at > now() and tapped = (
             select h.source_guid from public.frame_holiday_media h where h.guid = cur.version) then
          tapped := cur.version;
        end if;
        perform public.frame_mark(tapped, c.react_hold_s);
      end if;
    end if;
    return null;
  end if;
  select m.* into photo from public.frame_media m where m.attachment_guid = cur.guid;
  if not found or new.sent_at <= photo.sent_at then
    return null;                       -- the photo's own caption, or a message from before it
  end if;
  if new.kind = 'reaction' then
    if new.post_guid is distinct from photo.message_guid
       and not public.frame_same_message(cur.guid, coalesce(new.attachment_guid, '')) then
      return null;
    end if;
    ends := public.frame_slot_ceil(new.sent_at + make_interval(secs => c.live_mark_hold_s));
  else
    if new.target_guid is not null and new.target_guid <> photo.message_guid then
      return null;
    end if;
    ends := public.frame_slot_ceil(new.sent_at + make_interval(secs => c.text_hold_s));
  end if;
  ends := greatest(ends, cur.expires_at);
  -- A picture marked stays to the new end.
  pin := case when cur.version is not null and cur.pinned_until > now() then ends else cur.pinned_until end;
  if ends = cur.expires_at and pin is not distinct from cur.pinned_until then
    return null;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends, pinned_until = pin where id;
  perform set_config('frame.mark', '', true);
  return null;
exception when others then
  raise warning 'frame_thread_renew: % : %', new.guid, sqlerrm;
  return null;
end $function$;

CREATE OR REPLACE FUNCTION public.frame_unmark(picture text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  cur     public.frame_display;
  c       public.frame_clock;
  shown   text;               -- the photo held, whichever of its pictures is up
  photo   public.frame_media;
  natural_end timestamptz;
  marks   timestamptz;        -- the end the marks left give
  since   timestamptz := now() - interval '2 hours';     -- the marks looked at: every one of a new photo's hold
  thread  boolean := false;   -- the thread still has a text or a tapback on a new photo
  base    timestamptz;        -- a new photo's own hold, with the thread's texts and tapbacks
  ends    timestamptz;
  pin     timestamptz;
begin
  select * into cur from public.frame_display where id for update;
  if not found or cur.kind not in ('arrival', 'resume') or cur.expires_at <= now() then
    return false;
  end if;
  select * into c from public.frame_clock where id;
  if not cur.mark then since := least(since, cur.began_at); end if;
  shown := coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = coalesce(cur.version, cur.guid)),
                    cur.version, cur.guid);
  if picture is not null
     and coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = picture), picture) <> shown then
    return false;
  end if;
  select public.frame_slot_ceil(now() + make_interval(secs => p.slot_s / 2.0)) into natural_end
    from public.frame_slot_pick(now()) p;
  select max(public.frame_slot_ceil(k.at + k.held)) into marks
    from (select s.attachment_guid as on_picture, s.created_at as at, make_interval(secs => case when cur.mark then c.draw_hold_s else c.live_mark_hold_s end) as held
            from public.frame_strokes s where s.created_at > since
          union all
          select coalesce(r.version_guid, r.attachment_guid), r.created_at, make_interval(secs => case when cur.mark then c.react_hold_s else c.live_mark_hold_s end)
            from public.frame_reactions r where r.created_at > since
          union all
          select m.attachment_guid, t.sent_at, make_interval(secs => c.react_hold_s)
            from public.frame_messages t join public.frame_media m
              on m.attachment_guid = t.attachment_guid or (t.attachment_guid is null and m.message_guid = t.post_guid)
           where cur.mark and t.kind = 'reaction' and t.sent_at > since) k
   where coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = k.on_picture), k.on_picture) = shown;
  if not cur.mark then
    select m.* into photo from public.frame_media m where m.attachment_guid = shown;
    base := public.frame_hold_until(coalesce(cur.began_at, photo.claimed_at, cur.updated_at));
    select greatest(base, max(case when t.kind = 'reaction'
             then public.frame_slot_ceil(t.sent_at + make_interval(secs => c.live_mark_hold_s))
             else public.frame_slot_ceil(t.sent_at + make_interval(secs => c.text_hold_s)) end)), count(t.guid) > 0
      into base, thread
      from public.frame_messages t
     where t.sent_at > greatest(photo.sent_at, since)
       and case when t.kind = 'reaction'
                then t.post_guid is not distinct from photo.message_guid
                     or public.frame_same_message(cur.guid, coalesce(t.attachment_guid, ''))
                else t.target_guid is null or t.target_guid = photo.message_guid end;
  end if;
  ends := least(cur.expires_at, greatest(marks, base, natural_end));
  pin := case when cur.version is null then cur.pinned_until
              when cur.mark then ends
              when marks is not null or thread then least(cur.pinned_until, ends)
              else least(cur.pinned_until, ends, natural_end) end;
  if ends = cur.expires_at and pin is not distinct from cur.pinned_until then
    return false;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends, pinned_until = pin where id;
  perform set_config('frame.mark', '', true);
  return true;
end $function$;

update public.frame_display set as_sent = false where as_sent;
