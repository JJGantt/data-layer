-- Family frame: keep each photo's full-resolution original next to the frame's copy, for analysis on
-- the Mac (faces, people, depth). Originals are kept as sent (HEIC or JPEG) under originals/ in the
-- family-frame bucket; frames read only their copies.
alter table public.frame_media add column original_path text;

update storage.buckets
   set allowed_mime_types = array['image/jpeg', 'image/heic', 'image/heif'],
       file_size_limit = 52428800
 where id = 'family-frame';

drop policy family_frame_frames_read on storage.objects;
create policy family_frame_frames_read on storage.objects
  for select to authenticated
  using (bucket_id = 'family-frame' and public.is_frame() and name not like 'originals/%');
