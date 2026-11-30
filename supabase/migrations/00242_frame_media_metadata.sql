-- frame_media: what the photo itself says about where and when it was taken, read from its EXIF by
-- the Family Frame watcher before conversion (the JPEG a frame shows carries no metadata).
-- taken_at is null when the photo has no date-taken (a screenshot, a saved image); sent_at stands in.
alter table public.frame_media
  add column taken_at   timestamptz,
  add column latitude   double precision,
  add column longitude  double precision,
  add column altitude_m double precision,
  add column camera     text,
  add column exif       jsonb;
