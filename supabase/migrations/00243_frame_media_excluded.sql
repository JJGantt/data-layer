-- frame_media: 'excluded' marks an attachment the watcher decided is not a photo for the frames
-- (a sticker or a small graphic sent as an image), so it is never shown and never reprocessed.
alter table public.frame_media drop constraint frame_media_status_check;
alter table public.frame_media add constraint frame_media_status_check
  check (status in ('processing', 'ready', 'failed', 'excluded'));
