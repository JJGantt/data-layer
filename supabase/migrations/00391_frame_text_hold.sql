-- Non-Local Frame: a text in the family thread keeps a new photo up text_hold_s after it (30 minutes), a length of its
-- own, so the new-photo and drawing holds can change without it (non-local-frame docs/software.md § What is live, rule 5).
-- A text no longer starts the photo's own hold over. Everything else in both functions is as 00383 and 00389 left it.
alter table public.frame_clock add column if not exists text_hold_s integer not null default 1800
  check (text_hold_s between 60 and 7200);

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
begin
  select * into c from public.frame_clock where id;
  if new.sent_at < now() - make_interval(secs => greatest(c.text_hold_s, c.react_hold_s)) then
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
    ends := public.frame_slot_ceil(new.sent_at + make_interval(secs => c.react_hold_s));
  else
    if new.target_guid is not null and new.target_guid <> photo.message_guid then
      return null;
    end if;
    ends := public.frame_slot_ceil(new.sent_at + make_interval(secs => c.text_hold_s));
  end if;
  if ends <= cur.expires_at then
    return null;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends where id;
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
  pins    timestamptz;        -- and the end of the version they pin
  base    timestamptz;        -- a new photo's own hold, with the thread's texts and tapbacks
  ends    timestamptz;
  pin     timestamptz;
begin
  select * into cur from public.frame_display where id for update;
  if not found or cur.kind not in ('arrival', 'resume') or cur.expires_at <= now() then
    return false;
  end if;
  select * into c from public.frame_clock where id;
  shown := coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = coalesce(cur.version, cur.guid)),
                    cur.version, cur.guid);
  if picture is not null
     and coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = picture), picture) <> shown then
    return false;
  end if;
  select public.frame_slot_ceil(now() + make_interval(secs => p.slot_s / 2.0)) into natural_end
    from public.frame_slot_pick(now()) p;
  select max(case when cur.mark or not k.stroke then public.frame_slot_ceil(k.at + k.held)
                  else greatest(public.frame_slot_ceil(k.at + k.held), public.frame_hold_until(k.at)) end),
         max(k.at + k.held)
    into marks, pins
    from (select s.attachment_guid as on_picture, s.created_at as at, make_interval(secs => c.draw_hold_s) as held, true as stroke
            from public.frame_strokes s where s.created_at > now() - interval '2 hours'
          union all
          select coalesce(r.version_guid, r.attachment_guid), r.created_at, make_interval(secs => c.react_hold_s), false
            from public.frame_reactions r where r.created_at > now() - interval '2 hours') k
   where coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = k.on_picture), k.on_picture) = shown;
  if not cur.mark then
    select m.* into photo from public.frame_media m where m.attachment_guid = shown;
    base := public.frame_hold_until(coalesce(cur.began_at, photo.claimed_at, cur.updated_at));
    select greatest(base, max(case when t.kind = 'reaction'
             then public.frame_slot_ceil(t.sent_at + make_interval(secs => c.react_hold_s))
             else public.frame_slot_ceil(t.sent_at + make_interval(secs => c.text_hold_s)) end))
      into base
      from public.frame_messages t
     where t.sent_at > greatest(photo.sent_at, now() - interval '2 hours')
       and case when t.kind = 'reaction'
                then t.post_guid is not distinct from photo.message_guid
                     or public.frame_same_message(cur.guid, coalesce(t.attachment_guid, ''))
                else t.target_guid is null or t.target_guid = photo.message_guid end;
  end if;
  ends := least(cur.expires_at, greatest(marks, base, natural_end));
  pin := case when cur.version is null then cur.pinned_until
              when cur.mark then ends
              else least(cur.pinned_until, ends, greatest(pins, natural_end)) end;
  if ends = cur.expires_at and pin is not distinct from cur.pinned_until then
    return false;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends, pinned_until = pin where id;
  perform set_config('frame.mark', '', true);
  return true;
end $function$;
