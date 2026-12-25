-- Non-Local Frame: photos a person adds to the frames' archive from the companion app (non-local-frame
-- docs/software.md § Adding photos from the app). The phone starts a row, stores the file as uploads/<id>.<ext> in the
-- non-local-frame bucket and says it is stored; the Mac's photo watcher (watcher/uploads.py) claims the row, puts the
-- photo in frame_media and writes how it ended. Only a person's own phone may: the emulator's shared link, the frames
-- and guests have no person in their sign-in.
create table public.frame_uploads (
  id uuid primary key,
  path text not null unique,
  person text not null,
  household text not null,
  -- uploading: the phone is sending it. waiting: stored, for the Mac. working: a Mac has it. added: in the archive.
  -- duplicate: the archive already had it. refused: not a photo the frames take. failed: given up on. undone: taken back.
  status text not null default 'uploading'
    check (status in ('uploading', 'waiting', 'working', 'added', 'duplicate', 'refused', 'failed', 'undone')),
  attachment_guid text,
  error text,
  staged boolean not null default false,          -- the file is still under uploads/
  tries int not null default 0,
  claimed_by text,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index frame_uploads_person on public.frame_uploads (person, created_at desc);
create index frame_uploads_guid on public.frame_uploads (attachment_guid);
alter table public.frame_uploads enable row level security;
alter publication supabase_realtime add table public.frame_uploads;

create or replace function public.frame_uploads_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;
create trigger frame_uploads_touch before update on public.frame_uploads
  for each row execute function public.frame_uploads_touch();

-- The person whose own phone this sign-in is, or null.
create or replace function public.frame_upload_person() returns text language sql stable set search_path = public as $$
  select case when public.is_frame()
               and coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '') like 'phone-%'
               and coalesce(auth.jwt() -> 'app_metadata' ->> 'person', '') like 'p-%'
              then auth.jwt() -> 'app_metadata' ->> 'person' end
$$;

-- Every sign-in may ask (a page joins its realtime tables in one go, and one it may not select refuses the whole
-- join), and only a person's own phone is answered, with that person's rows.
grant select on public.frame_uploads to authenticated;
create policy frame_uploads_own on public.frame_uploads for select to authenticated
  using (person = public.frame_upload_person());

create or replace function public.frame_upload_start(p_id uuid, p_ext text) returns public.frame_uploads
language plpgsql security definer set search_path = public as $$
declare
  who text := public.frame_upload_person();
  homes text[];
  r public.frame_uploads;
begin
  select array_agg(h.household) into homes from public.frame_households h where h.user_id = auth.uid();
  if who is null or coalesce(array_length(homes, 1), 0) <> 1 then
    raise exception 'not a person''s own phone' using errcode = '42501';
  end if;
  if p_ext is null or p_ext not in ('jpg', 'heic', 'heif', 'png') then
    raise exception 'not a photo' using errcode = '22023';
  end if;
  insert into public.frame_uploads (id, path, person, household)
  values (p_id, 'uploads/' || p_id || '.' || p_ext, who, homes[1])
  on conflict (id) do nothing;
  select * into r from public.frame_uploads u where u.id = p_id and u.person = who;
  if not found then raise exception 'not yours' using errcode = '42501'; end if;
  return r;
end $$;

-- The file is there: the Mac's turn. Asked again after a lost answer it says how the row stands. One given up on is
-- taken up again (the phone's Retry, or a slow send the watcher's sweep had counted out).
create or replace function public.frame_upload_stored(p_id uuid) returns public.frame_uploads
language plpgsql security definer set search_path = public as $$
declare r public.frame_uploads;
begin
  select * into r from public.frame_uploads u
   where u.id = p_id and u.person = public.frame_upload_person() for update;
  if not found then raise exception 'not yours' using errcode = '42501'; end if;
  if r.status in ('uploading', 'failed') then
    if not exists (select 1 from storage.objects o where o.bucket_id = 'non-local-frame' and o.name = r.path) then
      raise exception 'the file is not stored' using errcode = '22023';
    end if;
    update public.frame_uploads u set status = 'waiting', staged = true, error = null, tries = 0,
           claimed_by = null, claimed_at = null
     where u.id = p_id returning * into r;
  end if;
  return r;
end $$;

create or replace function public.frame_upload_failed(p_id uuid, p_error text) returns public.frame_uploads
language plpgsql security definer set search_path = public as $$
declare r public.frame_uploads;
begin
  update public.frame_uploads u set status = 'failed', error = left(p_error, 500)
   where u.id = p_id and u.person = public.frame_upload_person() and u.status = 'uploading';
  select * into r from public.frame_uploads u where u.id = p_id and u.person = public.frame_upload_person();
  return r;
end $$;

-- An undone upload's photo off every screen, as frame_remove_media takes one off (00385): the row and its files stay.
-- Only a photo that came from an upload, never one of the thread's.
create or replace function public.frame_upload_take_off(r public.frame_uploads) returns void
language plpgsql security definer set search_path = public as $$
begin
  if r.status <> 'undone' or coalesce(r.attachment_guid, '') not like 'import-%' then return; end if;
  update public.frame_media m set status = 'removed', removed_at = now(), removed_by = 'upload:' || r.person
   where m.attachment_guid = r.attachment_guid and m.status = 'ready';
  if found then
    update public.frame_holiday_media h set status = 'removed'
     where h.source_guid = r.attachment_guid and h.status = 'ready';
    perform realtime.send(jsonb_build_object('guid', r.attachment_guid), 'removed', 'non-local-frame', false);
  end if;
end $$;

create or replace function public.frame_upload_undo(p_id uuid) returns public.frame_uploads
language plpgsql security definer set search_path = public as $$
declare r public.frame_uploads; was text;
begin
  select * into r from public.frame_uploads u
   where u.id = p_id and u.person = public.frame_upload_person() for update;
  if not found then raise exception 'not yours' using errcode = '42501'; end if;
  was := r.status;
  if was in ('uploading', 'waiting', 'working', 'added', 'failed') then
    update public.frame_uploads u set status = 'undone' where u.id = p_id returning * into r;
    if was = 'added' then perform public.frame_upload_take_off(r); end if;
  end if;
  return r;
end $$;

-- The Mac finished a photo that was undone while it was on it.
create or replace function public.frame_upload_undone(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare r public.frame_uploads;
begin
  if not (coalesce(auth.jwt() ->> 'role', '') = 'service_role' or public.is_service('frame-mac')) then
    raise exception 'not the watcher' using errcode = '42501';
  end if;
  select * into r from public.frame_uploads u where u.id = p_id;
  if found then perform public.frame_upload_take_off(r); end if;
end $$;

-- A photo the tagger finds is not one for the frames, or the admin deletes, says so on the upload it came from.
create or replace function public.frame_uploads_follow() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.frame_uploads u
     set status = case new.status when 'removed' then 'undone' else 'refused' end, error = coalesce(u.error, new.error)
   where u.attachment_guid = new.attachment_guid and u.status = 'added';
  return null;
end $$;
create trigger frame_uploads_follow after update of status on public.frame_media
  for each row when (old.status = 'ready' and new.status in ('removed', 'excluded'))
  execute function public.frame_uploads_follow();

-- What each photo looks like, as a small fingerprint (watcher/uploads.py look), so an upload that is already in the
-- archive is known whatever its name. A table of its own: a column on frame_media would send every row to every screen
-- when it is filled in.
create table public.frame_media_looks (
  attachment_guid text primary key references public.frame_media (attachment_guid) on delete cascade,
  look text not null
);
alter table public.frame_media_looks enable row level security;

-- The rented Mac's sign-in (00379).
grant update on public.frame_uploads to authenticated;
create policy svc_frame_mac_select on public.frame_uploads for select to authenticated using (public.is_service('frame-mac'));
create policy svc_frame_mac_update on public.frame_uploads for update to authenticated
  using (public.is_service('frame-mac')) with check (public.is_service('frame-mac'));
grant select, insert on public.frame_media_looks to authenticated;
create policy svc_frame_mac_select on public.frame_media_looks for select to authenticated using (public.is_service('frame-mac'));
create policy svc_frame_mac_insert on public.frame_media_looks for insert to authenticated with check (public.is_service('frame-mac'));
create policy svc_frame_mac_drop_upload on storage.objects for delete to authenticated
  using (bucket_id = 'non-local-frame' and name like 'uploads/%' and public.is_service('frame-mac'));

revoke all on function public.frame_uploads_touch(), public.frame_upload_person(), public.frame_upload_start(uuid, text),
  public.frame_upload_stored(uuid), public.frame_upload_failed(uuid, text), public.frame_upload_take_off(public.frame_uploads),
  public.frame_upload_undo(uuid), public.frame_upload_undone(uuid), public.frame_uploads_follow() from public, anon, authenticated;
grant execute on function public.frame_upload_person(), public.frame_upload_start(uuid, text), public.frame_upload_stored(uuid),
  public.frame_upload_failed(uuid, text), public.frame_upload_undo(uuid), public.frame_upload_undone(uuid) to authenticated, service_role;

-- The file: only to the path of a row this person started and that is still waiting for it.
create policy non_local_frame_upload_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'non-local-frame' and name like 'uploads/%'
              and exists (select 1 from public.frame_uploads u where u.path = objects.name
                            and u.person = public.frame_upload_person() and u.status in ('uploading', 'failed')));

update storage.buckets set allowed_mime_types = array_append(allowed_mime_types, 'image/png')
where id = 'non-local-frame' and not ('image/png' = any(allowed_mime_types));

drop policy non_local_frame_frames_read on storage.objects;
create policy non_local_frame_frames_read on storage.objects
  for select to authenticated
  using (bucket_id = 'non-local-frame' and public.is_frame() and name not like 'originals/%'
         and name not like 'holiday-edits/%' and name not like 'uploads/%');
