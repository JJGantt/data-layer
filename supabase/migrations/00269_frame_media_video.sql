-- frame_media: videos from the family thread (non-local-frame watcher/video.py).
-- A video row is kind 'video'. Its storage_path, portrait_path and original_path are its resting frame as a
-- photo (the frame Claude picks to stand for it), so everything built on photos works on it unchanged.
-- The video itself, re-encoded to HEVC for the Pi 5's hardware decoder, is video_path (fitting 1280x800) and
-- video_portrait_path (fitting 800x1280); video_original_path is the file as sent. frames_path is a numbered
-- sheet of frames across it, which the tagger describes. duration_s is its length, poster_s where the resting
-- frame sits in it.
alter table public.frame_media drop constraint if exists frame_media_kind_check;
alter table public.frame_media add constraint frame_media_kind_check check (kind in ('photo', 'video'));

alter table public.frame_media
  add column video_path text,
  add column video_portrait_path text,
  add column video_original_path text,
  add column frames_path text,
  add column duration_s real,
  add column poster_s real;

update storage.buckets
   set allowed_mime_types = array['image/jpeg', 'image/heic', 'image/heif', 'video/mp4', 'video/quicktime']
 where id = 'non-local-frame';
