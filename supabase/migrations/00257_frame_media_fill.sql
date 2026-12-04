-- frame_media: a portrait photo's landscape copy cut to a wider shape around the people in it
-- (faces/tag.py), so it fills more of a landscape screen. fill_rows is the band kept, [top, bottom] as
-- fractions of the photo's height; drawings are stored in whole-photo fractions and mapped through it.
alter table public.frame_media add column fill_path text, add column fill_rows jsonb;
