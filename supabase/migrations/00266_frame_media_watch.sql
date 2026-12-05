-- frame_media: each photo's copy cut to the Apple Watch's shape around the people in it
-- (non-local-frame faces/tag.py, tagrules.watch_box), the background behind the games on the watch.
-- watch_box is [x0, y0, x1, y1] as fractions of the photo; watch_path is that box cut from the original.
alter table public.frame_media add column watch_path text, add column watch_box jsonb;
