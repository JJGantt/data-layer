-- Christmas arrival edits use the same normalized fill crop Claude selected for the original photo.
-- Keep the full landscape and portrait versions too, so either frame orientation can show them whole.
alter table public.frame_holiday_media
  add column width integer,
  add column height integer,
  add column fill_path text,
  add column fill_box jsonb,
  add column prompt text;
