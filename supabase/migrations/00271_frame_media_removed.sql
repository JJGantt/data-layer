-- frame_media 'removed': a photo Jared took off the frames from his admin frame (non-local-frame docs/admin.md,
-- Delete photo). Every reader shows only status 'ready' (the frames' RLS policy, and every job's own filter), so a
-- removed row is gone from every frame, the phone app and every job, while the row and every stored copy stay.
-- Putting one back is setting its status to 'ready' again.
--
-- Only a frame whose user has app_metadata.admin = true may remove (frame_remove_media), and only a ready photo.
-- The frames cannot hear the change over postgres_changes (the row no longer passes their read policy), so the
-- function also broadcasts 'removed' on their channel, which makes each one read its photo list again.
alter table public.frame_media drop constraint frame_media_status_check;
alter table public.frame_media add constraint frame_media_status_check
  check (status in ('processing', 'ready', 'failed', 'excluded', 'removed'));
alter table public.frame_media add column removed_at timestamptz;
alter table public.frame_media add column removed_by text;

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
  if n > 0 then
    perform realtime.send(jsonb_build_object('guid', guid), 'removed', 'non-local-frame', false);
  end if;
  return n > 0;
end $$;

revoke all on function public.frame_remove_media(text) from public, anon;
grant execute on function public.frame_remove_media(text) to authenticated;
