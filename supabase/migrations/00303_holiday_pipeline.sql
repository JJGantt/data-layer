-- Non-Local Frame: the admin gallery as the holiday pipeline's command center (non-local-frame docs/admin.md
-- § Gallery). A photo whose every try was rejected is kept as a frame_holiday_media row with status 'rejected'
-- (its last try as the picture, every round in casting), never shown on a frame; admin sign-ins read every row.
-- frame_holiday_pipeline holds, per holiday, what the generator on the Mac is running with: the fixed prompts and
-- targets (config), the casting ledger as the director last saw it, and the Codex image allowance.
alter table public.frame_holiday_media drop constraint frame_holiday_media_status_check;
alter table public.frame_holiday_media
  add constraint frame_holiday_media_status_check check (status in ('ready', 'removed', 'retired', 'rejected'));

create policy frame_holiday_media_admin_read on public.frame_holiday_media
  for select to authenticated
  using (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true');

create table public.frame_holiday_pipeline (
  holiday text primary key,
  config jsonb,
  ledger text,
  allowance jsonb,
  updated_at timestamptz not null default now()
);
alter table public.frame_holiday_pipeline enable row level security;
revoke all on public.frame_holiday_pipeline from anon, authenticated;
grant select on public.frame_holiday_pipeline to authenticated;
create policy frame_holiday_pipeline_admin_read on public.frame_holiday_pipeline
  for select to authenticated
  using (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true');

alter publication supabase_realtime add table public.frame_holiday_pipeline;
