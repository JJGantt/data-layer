-- Non-Local Frame: 'retired' is a holiday version kept but not used: never shown on a frame (frames read only
-- 'ready') and not counted in the casting ledger. The Christmas versions made by the old one-shot prompt, before the
-- directed edit (which records casting), are retired; the directed ones are the Christmas set.
alter table public.frame_holiday_media drop constraint frame_holiday_media_status_check;
alter table public.frame_holiday_media
  add constraint frame_holiday_media_status_check check (status in ('ready', 'removed', 'retired'));
update public.frame_holiday_media set status = 'retired'
 where holiday = 'Christmas' and status = 'ready' and casting is null;
