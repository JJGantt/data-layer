-- The photo of a message (photos sent together) that the frames land on and hold after playing through
-- them: chosen by Claude once every photo of the message is tagged (family-frame faces/tag.py pick_best).
-- True on exactly one photo of a message of two or more, false on the rest, null until chosen.
alter table public.frame_media add column group_best boolean;
