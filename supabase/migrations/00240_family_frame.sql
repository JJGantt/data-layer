-- Family Frame (repo JJGantt/family-frame): photos from the family iMessage thread, shown on the
-- frames in each household.
--
-- A Mac watcher reads the thread, claims each new photo by inserting its row (the unique
-- attachment_guid is the claim: a second Mac's insert conflicts and it moves on), converts it to a
-- 1280x800 JPEG, uploads it to the `family-frame` bucket and marks the row ready. The watcher uses
-- the service key.
--
-- A frame signs in as its own Supabase Auth user, created by the admin API with
-- app_metadata.role = 'frame' (users cannot set app_metadata themselves, and email sign-up is open on
-- this project, so `authenticated` alone proves nothing). It reads ready rows and their images, and
-- hears new ones over realtime. Nothing else is granted to it.

create table public.frame_media (
  id               uuid primary key default gen_random_uuid(),
  attachment_guid  text not null unique,
  message_guid     text not null,
  sent_at          timestamptz not null,
  sender           text,
  caption          text,
  kind             text not null default 'photo' check (kind in ('photo')),
  status           text not null default 'processing' check (status in ('processing', 'ready', 'failed')),
  storage_path     text,
  width            int,
  height           int,
  claimed_by       text not null,
  claimed_at       timestamptz not null default now(),
  ready_at         timestamptz,
  error            text
);

create index frame_media_ready_sent on public.frame_media (sent_at desc) where status = 'ready';

alter table public.frame_media enable row level security;

create or replace function public.is_frame() returns boolean
language sql stable as $$
  select coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'frame'
$$;

grant select on public.frame_media to authenticated;
create policy frame_media_frames_read on public.frame_media
  for select to authenticated
  using (public.is_frame() and status = 'ready');

alter publication supabase_realtime add table public.frame_media;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('family-frame', 'family-frame', false, 15728640, array['image/jpeg'])
on conflict (id) do nothing;

create policy family_frame_frames_read on storage.objects
  for select to authenticated
  using (bucket_id = 'family-frame' and public.is_frame());
