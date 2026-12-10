-- A stroke may be drawn on a holiday version (frame_holiday_media) as well as on a photo (frame_media). A version
-- is its own picture with its own crop, so its strokes are kept under its own guid, not its source photo's.
-- A foreign key can name only one table, so the reference becomes a check on insert and a delete from either
-- table takes that picture's strokes with it. A stroke on neither is refused as a foreign key violation (23503),
-- which PostgREST answers with 409, as before.
alter table public.frame_strokes drop constraint if exists frame_strokes_attachment_guid_fkey;

create or replace function public.frame_strokes_picture_exists() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.frame_media where attachment_guid = new.attachment_guid)
     or exists (select 1 from public.frame_holiday_media where guid = new.attachment_guid) then
    return new;
  end if;
  raise exception 'no photo or holiday version %', new.attachment_guid using errcode = '23503';
end $$;

drop trigger if exists frame_strokes_picture on public.frame_strokes;
create trigger frame_strokes_picture before insert or update of attachment_guid on public.frame_strokes
  for each row execute function public.frame_strokes_picture_exists();

create or replace function public.frame_strokes_drop_with_picture() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.frame_strokes
   where attachment_guid = case when tg_table_name = 'frame_media' then old.attachment_guid else old.guid end;
  return old;
end $$;

drop trigger if exists frame_strokes_with_photo on public.frame_media;
create trigger frame_strokes_with_photo after delete on public.frame_media
  for each row execute function public.frame_strokes_drop_with_picture();
drop trigger if exists frame_strokes_with_version on public.frame_holiday_media;
create trigger frame_strokes_with_version after delete on public.frame_holiday_media
  for each row execute function public.frame_strokes_drop_with_picture();
