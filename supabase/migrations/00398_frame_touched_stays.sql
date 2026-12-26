-- Non-Local Frame: a new photo anyone has interacted with stays as sent for the whole of its hold and never turns into its
-- holiday version under it (non-local-frame docs/software.md § What is live, rule 4). A stroke or a reaction holds the
-- exact picture marked to the hold's end; a text or a tapback in the thread sets `as_sent`, which every device keeps the
-- photo as sent by, unless its version was already up. Everything else in the four functions is as 00389, 00394 and
-- 00396 left it.
alter table public.frame_display add column if not exists as_sent boolean not null default false;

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
      new.as_sent := old.as_sent;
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
  new.version := null; new.mark := false; new.pinned_until := null; new.as_sent := false;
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
         pinned_until = pin, expires_at = ends, as_sent = (live and not cur.mark and cur.as_sent and src is null)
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
  keep  boolean;
begin
  select * into c from public.frame_clock where id;
  if new.sent_at < now() - make_interval(secs => greatest(c.text_hold_s, c.live_mark_hold_s)) then
    return null;                       -- an old message read late
  end if;
  select * into cur from public.frame_display where id for update;
  if not found or cur.mark or cur.kind not in ('arrival', 'resume') or cur.expires_at <= now() then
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
  -- A picture marked stays to the new end. One nobody marked stays as sent, unless its version is already up.
  if cur.version is not null and cur.pinned_until > now() then
    pin := ends;
    keep := cur.as_sent or cur.version = photo.attachment_guid;
  else
    pin := cur.pinned_until;
    keep := cur.as_sent or not exists (
      select 1 from public.frame_holiday_media h
       where h.source_guid = photo.attachment_guid and h.status = 'ready'
         and h.holiday = (select p.holiday from public.frame_slot_pick(now()) p));
  end if;
  if ends = cur.expires_at and pin is not distinct from cur.pinned_until and keep = cur.as_sent then
    return null;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends, pinned_until = pin, as_sent = keep where id;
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
            from public.frame_reactions r where r.created_at > since) k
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
  thread := cur.as_sent and thread;
  if ends = cur.expires_at and pin is not distinct from cur.pinned_until and thread = cur.as_sent then
    return false;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends, pinned_until = pin, as_sent = thread where id;
  perform set_config('frame.mark', '', true);
  return true;
end $function$;
