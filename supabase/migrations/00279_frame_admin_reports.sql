-- Send screenshot from an admin phone (non-local-frame docs/admin.md § The phone). The phone page renders
-- itself to a PNG, uploads it to `shared-images` as frame-report-<uuid>.png with its own frame sign-in, and
-- inserts a row here. The hub (status-hub routes/framereports.js) hears the INSERT over realtime, claims the
-- row (claimed_at), starts a session in the non-local-frame repo with the picture, and writes back `session`
-- or `error`. Only frame users with app_metadata.admin = true may insert or upload; frames read nothing back.
create table public.frame_admin_reports (
  id uuid primary key default gen_random_uuid(),
  frame text not null default coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', ''),
  image text not null check (image ~ '^frame-report-[0-9a-f-]{36}\.png$'),
  state jsonb not null default '{}',
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  session text,
  error text
);

alter table public.frame_admin_reports enable row level security;
revoke all on public.frame_admin_reports from anon, authenticated;
grant insert on public.frame_admin_reports to authenticated;

create policy frame_admin_reports_insert on public.frame_admin_reports
  for insert to authenticated
  with check (
    public.is_frame()
    and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true'
    and frame = auth.jwt() -> 'app_metadata' ->> 'frame'
  );

alter publication supabase_realtime add table public.frame_admin_reports;

-- The picture itself: an admin frame may add (never read, replace or delete) frame-report-<uuid>.png.
create policy shared_images_frame_report_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'shared-images'
    and name ~ '^frame-report-[0-9a-f-]{36}\.png$'
    and public.is_frame()
    and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true'
  );

-- 00190 already allows image/png; kept true here in case the list is ever narrowed.
update storage.buckets
set allowed_mime_types = array_append(allowed_mime_types, 'image/png')
where id = 'shared-images' and not ('image/png' = any(allowed_mime_types));
