-- Holiday edits are a separate feed so ordinary family-photo rotation stays unchanged.
alter table public.frame_display
  add column mode text not null default 'normal' check (mode in ('normal', 'holiday')),
  add column holiday text not null default 'holiday';

create table public.frame_holiday_media (
  guid text primary key,
  source_guid text not null references public.frame_media (attachment_guid),
  holiday text not null default 'holiday',
  style text not null check (style in ('cartoon', 'realistic')),
  storage_path text not null,
  portrait_path text not null,
  status text not null default 'ready' check (status in ('ready', 'removed')),
  created_at timestamptz not null default now()
);

create index frame_holiday_media_pick on public.frame_holiday_media (holiday, created_at, guid)
  where status = 'ready';

alter table public.frame_holiday_media enable row level security;
grant select on public.frame_holiday_media to authenticated;
create policy frame_holiday_media_frames_read on public.frame_holiday_media
  for select to authenticated using (public.is_frame() and status = 'ready');

alter publication supabase_realtime add table public.frame_holiday_media;
