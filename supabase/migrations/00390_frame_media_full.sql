-- The full-screen crops of a photo and of a holiday version (non-local-frame faces/tag.py make_full, Settings > Crop >
-- Full frame): {"landscape": {"path", "box"}, "portrait": {"path", "box"}}, one for each way a frame stands. box is
-- [x0, y0, x1, y1] as fractions of the picture, path that box cut from the original, null when box is all of it.
alter table public.frame_media add column if not exists "full" jsonb;
alter table public.frame_holiday_media add column if not exists "full" jsonb;
