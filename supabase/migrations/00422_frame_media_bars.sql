-- The blurred bars beside a photo, made once for each screen that shows it (non-local-frame watcher/bars.py): {"frame-landscape":
-- path, "frame-portrait": path, "phone-landscape": path, "phone-portrait": path}, each a small finished picture in the
-- photos' bucket, stretched over the screen behind the photo. Null until they are made.
alter table public.frame_media add column if not exists bars jsonb;
alter table public.frame_holiday_media add column if not exists bars jsonb;
