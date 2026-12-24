-- Non-Local Frame: a picture taken off while every device holds it lets the hold go however it was taken off (Delete
-- photo, the flag's Remove image, a version retired, a row changed by hand), so it hangs on the status itself rather
-- than on each function. Deferred to the commit, when the play order the slot's pick comes from no longer has it.
create or replace function public.frame_removed_let_go() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.frame_let_go(array[case when tg_table_name = 'frame_media' then to_jsonb(new) ->> 'attachment_guid'
                                         else to_jsonb(new) ->> 'guid' end]);
  return null;
end $$;
revoke all on function public.frame_removed_let_go() from public, anon, authenticated;

drop trigger if exists frame_media_removed_let_go on public.frame_media;
create constraint trigger frame_media_removed_let_go after update on public.frame_media
  deferrable initially deferred for each row
  when (old.status = 'ready' and new.status = 'removed') execute function public.frame_removed_let_go();
drop trigger if exists frame_holiday_media_removed_let_go on public.frame_holiday_media;
create constraint trigger frame_holiday_media_removed_let_go after update on public.frame_holiday_media
  deferrable initially deferred for each row
  when (old.status = 'ready' and new.status in ('removed', 'retired')) execute function public.frame_removed_let_go();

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
