-- Non-Local Frame: two more flag reasons (non-local-frame docs/software.md § The flag): `style` (the style edits
-- don't fit this photo) and `nostyle` (no style edits would fit this photo).
alter table public.frame_dislikes drop constraint frame_dislikes_reason_check;
alter table public.frame_dislikes add constraint frame_dislikes_reason_check
  check (reason in ('me', 'someone', 'ai', 'theme', 'style', 'nostyle', 'other'));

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
    update public.frame_holiday_media h set status = 'removed'
     where h.source_guid = frame_dislike_media.guid and h.status = 'ready';
    if n > 0 then
      perform realtime.send(jsonb_build_object('guid', frame_dislike_media.guid), 'removed', 'non-local-frame', false);
    end if;
  end if;
  insert into public.frame_dislikes (guid, holiday, reason, frame, removed)
  values (frame_dislike_media.guid, version, reason, who, n > 0);
  return n > 0;
end $$;
