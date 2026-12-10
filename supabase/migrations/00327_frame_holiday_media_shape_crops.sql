-- A holiday version's own watch and phone crops (non-local-frame docs/holidays.md § A version's fill crop): the
-- source photo's crops carried onto the version, so the watch and the companion app cut it as they cut the photo.
alter table public.frame_holiday_media
  add column if not exists watch_path text,
  add column if not exists watch_box jsonb,
  add column if not exists phone jsonb;
