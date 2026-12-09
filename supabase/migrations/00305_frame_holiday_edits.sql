-- Non-Local Frame: Edit, a spoken change to one holiday version, asked for from the admin gallery on the phone
-- (non-local-frame docs/admin.md § The phone, Gallery). The phone records Jared saying what to change, stores the
-- recording as holiday-edits/<uuid>.<ext> in the non-local-frame bucket, and calls frame_request_holiday_edit. The
-- Mac's generator (non-local-frame faces/holiday_requests.py) claims the row like any other request, transcribes the
-- recording into `instruction`, has the director turn it into an edit under the standing rules, makes and checks it,
-- and answers with a new version (version_guid); the version it started from is left as it was.
alter table public.frame_holiday_requests
  add column kind text not null default 'make' check (kind in ('make', 'edit')),
  add column base_version_guid text references public.frame_holiday_media (guid) on delete set null,
  add column audio_path text,
  add column instruction text;

create or replace function public.frame_request_holiday_edit(base_version_guid text, audio_path text)
returns public.frame_holiday_requests
language plpgsql security definer set search_path = public as $$
declare v public.frame_holiday_media; r public.frame_holiday_requests;
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  if coalesce(audio_path, '') !~ '^holiday-edits/[0-9a-f-]{36}\.(m4a|mp4|webm|ogg|wav)$' then
    raise exception 'no recording' using errcode = '22023';
  end if;
  select * into v from public.frame_holiday_media m where m.guid = frame_request_holiday_edit.base_version_guid;
  if not found then
    raise exception 'no such version' using errcode = '22023';
  end if;
  insert into public.frame_holiday_requests (source_guid, holiday, requested_by, kind, base_version_guid, audio_path)
  values (v.source_guid, v.holiday, coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', ''), 'edit', v.guid,
          frame_request_holiday_edit.audio_path)
  returning * into r;
  return r;
end $$;

revoke all on function public.frame_request_holiday_edit(text, text) from public, anon;
grant execute on function public.frame_request_holiday_edit(text, text) to authenticated;

-- The recording itself: only an admin frame user, only under holiday-edits/. Read by the Mac with the service key.
create policy non_local_frame_holiday_edit_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'non-local-frame'
    and name ~ '^holiday-edits/[0-9a-f-]{36}\.(m4a|mp4|webm|ogg|wav)$'
    and public.is_frame()
    and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true'
  );

update storage.buckets
set allowed_mime_types = allowed_mime_types || array['audio/mp4', 'audio/x-m4a', 'audio/webm', 'audio/ogg', 'audio/wav']
where id = 'non-local-frame' and not ('audio/mp4' = any(allowed_mime_types));

-- Frames read every copy in the bucket but never originals/ (00261), and never these recordings either.
drop policy non_local_frame_frames_read on storage.objects;
create policy non_local_frame_frames_read on storage.objects
  for select to authenticated
  using (bucket_id = 'non-local-frame' and public.is_frame() and name not like 'originals/%'
         and name not like 'holiday-edits/%');
