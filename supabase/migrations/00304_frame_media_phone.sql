-- frame_media: each photo cut to the iPhone's screen, held sideways and upright, for the companion app, which shows
-- every photo full screen (non-local-frame faces/tag.py make_phone, tagrules.shape_box).
-- phone is {"landscape": {"path", "box"}, "portrait": {"path", "box"}}: box is [x0, y0, x1, y1] as fractions of the
-- photo, path that box cut from the original.
alter table public.frame_media add column phone jsonb;
