-- Non-Local Frame: Delete photo on the admin frame (non-local-frame docs/admin.md). Deleting a family photo takes
-- every holiday version of it off too; deleting a holiday version (frame_remove_holiday_media) takes off only that
-- version and leaves the photo.
create or replace function public.frame_remove_media(guid text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  who text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
  n int;
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_media set status = 'removed', removed_at = now(), removed_by = who
   where attachment_guid = guid and status = 'ready';
  get diagnostics n = row_count;
  update public.frame_holiday_media set status = 'removed' where source_guid = guid and status = 'ready';
  if n > 0 then
    perform realtime.send(jsonb_build_object('guid', guid), 'removed', 'non-local-frame', false);
  end if;
  return n > 0;
end $$;

create or replace function public.frame_remove_holiday_media(guid text) returns boolean
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_holiday_media h set status = 'removed' where h.guid = frame_remove_holiday_media.guid
     and h.status = 'ready';
  get diagnostics n = row_count;
  return n > 0;
end $$;

revoke all on function public.frame_remove_holiday_media(text) from public, anon;
grant execute on function public.frame_remove_holiday_media(text) to authenticated;
