-- Non-Local Frame (non-local-frame docs/captions.md § Stickers from the thread): a sticker somebody puts on a photo in
-- the family thread is a frame_messages reaction named 'sticker', and this is its picture as the frames draw it: {placed
-- (put there by hand, not given as a tapback), path (in the non-local-frame bucket), w, h, rows (its outline), color,
-- frames}. Null on everything else.
alter table public.frame_messages add column sticker jsonb;
