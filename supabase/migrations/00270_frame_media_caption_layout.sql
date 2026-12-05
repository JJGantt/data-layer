-- frame_media.caption_layout: where the message's caption goes on the frame (non-local-frame
-- faces/caption_layout.py, docs/captions.md). The same object on every row of a message: the caption it was
-- laid out for, the photos it covers, and for each orientation, game and Settings caption size the lines, font
-- size and place, at the 1280x800 / 800x1280 screen. Null for a message with no caption or not laid out yet.
alter table public.frame_media add column caption_layout jsonb;
