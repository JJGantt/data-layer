-- Non-Local Frame: a tapback in the family thread on a photo no longer on screen brings that photo back on every frame,
-- as sent, for a reaction's time (non-local-frame docs/software.md § What is live, rule 5; Jared, 2026-12-27). A new
-- photo that is live, or another picture marked first, is never replaced by one. Taken back, it gives its time back.
-- Everything else in the two functions is as 00398 left it.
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
  thread := cur.as_sent and thread;
  if ends = cur.expires_at and pin is not distinct from cur.pinned_until and thread = cur.as_sent then
    return false;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends, pinned_until = pin, as_sent = thread where id;
  perform set_config('frame.mark', '', true);
  return true;
end $function$;
