-- Non-Local Frame (repo JJGantt/non-local-frame, formerly family-frame): the photo bucket under the
-- project's name. Same limits and the same rule as `family-frame` (00240, 00245): frames read the copies,
-- never originals/. Storage cannot rename a bucket, so the objects are copied across by the storage API
-- and the old bucket is dropped in 00262 once every reader uses this one.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('non-local-frame', 'non-local-frame', false, 52428800, array['image/jpeg', 'image/heic', 'image/heif'])
on conflict (id) do nothing;

create policy non_local_frame_frames_read on storage.objects
  for select to authenticated
  using (bucket_id = 'non-local-frame' and public.is_frame() and name not like 'originals/%');
