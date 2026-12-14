-- Non-Local Frame: the flag takes off only the picture on screen (non-local-frame docs/software.md § The flag). A flagged
-- family photo leaves rotation alone; its holiday versions stay, as a flagged holiday version leaves its photo and the
-- photo's other versions. Nothing is deleted: the row's status goes to 'removed', the files stay in storage, and every
-- flag is a frame_dislikes row (which picture, whether it was a holiday version, the reason, the sign-in, when), so what
-- people flag can be looked at later and any picture put back by setting its status to 'ready'.
create or replace function public.frame_dislike_media(guid text, reason text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  who text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
  version boolean;
  n int;
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  if reason not in ('me', 'someone', 'ai', 'theme', 'style', 'nostyle', 'other') then
    raise exception 'unknown reason %', reason using errcode = '22023';
  end if;
  version := exists (select 1 from public.frame_holiday_media h where h.guid = frame_dislike_media.guid);
  if version then
    update public.frame_holiday_media h set status = 'removed'
     where h.guid = frame_dislike_media.guid and h.status = 'ready';
    get diagnostics n = row_count;
  else
    update public.frame_media m set status = 'removed', removed_at = now(), removed_by = who
     where m.attachment_guid = frame_dislike_media.guid and m.status = 'ready';
    get diagnostics n = row_count;
    if n > 0 then
      perform realtime.send(jsonb_build_object('guid', frame_dislike_media.guid), 'removed', 'non-local-frame', false);
    end if;
  end if;
  insert into public.frame_dislikes (guid, holiday, reason, frame, removed)
  values (frame_dislike_media.guid, version, reason, who, n > 0);
  return n > 0;
end $$;
