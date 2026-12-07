-- Non-Local Frame updates (non-local-frame docs/frame-updates.md). A release is a commit of the frame repo's main
-- that every frame should run; bin/deploy-frames writes one with the service key. Each frame's updater
-- (frame/updater.py) hears it over realtime, pulls that commit from GitHub, restarts the app and writes the commit
-- it now runs to frame_versions, which is how the deploy knows every frame took it.
create table public.frame_releases (
  id         bigserial primary key,
  commit     text not null check (commit ~ '^[0-9a-f]{40}$'),
  created_at timestamptz not null default now()
);
alter table public.frame_releases enable row level security;
revoke all on public.frame_releases from anon, authenticated;
grant select on public.frame_releases to authenticated;
create policy frame_releases_read on public.frame_releases
  for select to authenticated using (public.is_frame());
alter publication supabase_realtime add table public.frame_releases;

-- One row per frame, named as its sign-in is (frame-nash for frame-nash@frames.non-local-frame.local), written
-- only by that frame: the commit it runs, and the error of its last update when that update failed.
create table public.frame_versions (
  frame      text primary key,
  commit     text not null,
  error      text,
  updated_at timestamptz not null default now()
);
alter table public.frame_versions enable row level security;
revoke all on public.frame_versions from anon, authenticated;
grant select, insert, update on public.frame_versions to authenticated;
create policy frame_versions_read on public.frame_versions
  for select to authenticated using (public.is_frame());
create policy frame_versions_own_insert on public.frame_versions
  for insert to authenticated
  with check (public.is_frame() and frame = split_part(auth.jwt() ->> 'email', '@', 1));
create policy frame_versions_own_update on public.frame_versions
  for update to authenticated
  using (public.is_frame() and frame = split_part(auth.jwt() ->> 'email', '@', 1))
  with check (public.is_frame() and frame = split_part(auth.jwt() ->> 'email', '@', 1));
