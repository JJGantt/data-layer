-- Family frame: the colour the halo lights in when a photo arrives (family-frame watcher/glow.py), and
-- Claude's description of the photo with the structured details pulled from it (faces/tag.py).
alter table frame_media add column if not exists color text;
alter table frame_media add column if not exists description text;
alter table frame_media add column if not exists details jsonb;
