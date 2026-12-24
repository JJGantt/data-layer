-- Non-Local Frame: a picture taken off (Delete photo) while every device holds it ends the hold on every device, which
-- goes to the slot's picture. Left alone, the row names a picture no device has until the hold's own end, and a frame
-- starting meanwhile waits for it.
create or replace function public.frame_let_go(pictures text[]) returns boolean
language plpgsql security definer set search_path = public as $$
declare pick text;
begin
  select p.guid into pick from public.frame_slot_pick(now()) p;
  if pick is null then return false; end if;
  update public.frame_display d set kind = 'release', guid = pick
   where d.id and d.kind in ('arrival', 'resume') and d.expires_at > now()
     and (d.guid = any (pictures) or d.version = any (pictures));
  return found;
end $$;
revoke all on function public.frame_let_go(text[]) from public, anon, authenticated;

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
    perform public.frame_let_go(array(select h.guid from public.frame_holiday_media h
                                       where h.source_guid = frame_remove_media.guid) || frame_remove_media.guid);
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
  if n > 0 then
    perform public.frame_let_go(array[frame_remove_holiday_media.guid]);
  end if;
  return n > 0;
end $$;
