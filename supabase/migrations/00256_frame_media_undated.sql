-- Family frames: a photo whose date is not known. A thread photo always has its message's send time; an
-- imported one (AirDropped from another thread) has only its own date taken, and that is believed only
-- when the file names the camera that took it (watcher/metadata.py): a saved image is stamped with the
-- moment it was saved. An undated photo stays in the archive but out of everything ordered or matched by
-- date (the newest-first stream, baby mode and its ages). Its sent_at is a placeholder.
alter table public.frame_media add column undated boolean not null default false;

update public.frame_media set taken_at = null where camera is null and taken_at is not null;
update public.frame_media set undated = true, ages = null
 where attachment_guid like 'import-%' and taken_at is null;
