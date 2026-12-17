-- Non-Local Frame: frame_remove_media (00291) named its parameter `guid`, which frame_holiday_media also has as a
-- column, so its second update failed with 42702 (column reference "guid" is ambiguous) and every Delete photo was
-- rolled back. The parameter is now always qualified with the function's name.
create or replace function public.frame_remove_media(guid text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  who text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
  n int;
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_media m set status = 'removed', removed_at = now(), removed_by = who
   where m.attachment_guid = frame_remove_media.guid and m.status = 'ready';
  get diagnostics n = row_count;
  update public.frame_holiday_media h set status = 'removed'
   where h.source_guid = frame_remove_media.guid and h.status = 'ready';
  if n > 0 then
    perform realtime.send(jsonb_build_object('guid', frame_remove_media.guid), 'removed', 'non-local-frame', false);
  end if;
  return n > 0;
end $$;
