-- The backup of the frames' pictures on the rented Mac (README § The frame pictures' backup) signs in as `frame-backup`.
-- It lists and downloads the two frame buckets, and can write, change or delete nothing. `holiday-edits/` holds voice
-- recordings, which are not to be copied to that Mac.
create policy svc_frame_backup_read on storage.objects for select to authenticated
  using (bucket_id in ('non-local-frame', 'family-frame') and name not like 'holiday-edits/%'
         and public.is_service('frame-backup'));
