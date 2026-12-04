-- frame_media: the landscape-or-portrait crop is a box, not only a band of rows: a portrait photo is cut
-- top and bottom for a landscape screen, a landscape photo left and right for a portrait one.
-- fill_box is [x0, y0, x1, y1] as fractions of the photo; fill_path is that box cut from the original.
alter table public.frame_media drop column fill_rows, add column fill_box jsonb;
