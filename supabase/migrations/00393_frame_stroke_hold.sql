-- Non-Local Frame: a stroke holds its picture draw_hold_s after it and no more, on a new photo too (non-local-frame
-- docs/software.md § What is live, rule 4). On a new photo it no longer starts the photo's own hold over: it runs that
-- hold on when it would end sooner, and never shortens it. frame_unmark works the same end out when a mark is taken
-- back; everything else in it is as 00391 left it.
create or replace function public.frame_stroke_marks() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  perform public.frame_mark(new.attachment_guid, (select draw_hold_s from public.frame_clock where id), false);
  return null;
exception when others then
  raise warning 'frame_stroke_marks: % on %: %', new.id, new.attachment_guid, sqlerrm;
  return null;
end $$;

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
  select max(public.frame_slot_ceil(k.at + k.held)), max(k.at + k.held)
    into marks, pins
    from (select s.attachment_guid as on_picture, s.created_at as at, make_interval(secs => c.draw_hold_s) as held
            from public.frame_strokes s where s.created_at > now() - interval '2 hours'
          union all
          select coalesce(r.version_guid, r.attachment_guid), r.created_at, make_interval(secs => c.react_hold_s)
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
