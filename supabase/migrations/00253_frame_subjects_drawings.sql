-- Family frame: where the people are in each photo, so a caption can be placed clear of them, and the
-- drawings people make on photos from their frames.
--
-- subjects: {"people": [[x0,y0,x1,y1], ...], "faces": [[x0,y0,x1,y1], ...]}, boxes as fractions of the
-- upright photo: every person YOLO finds and every face InsightFace finds, named or not
-- (family-frame faces/subjects.py).
alter table public.frame_media add column if not exists subjects jsonb;

-- One row per stroke, drawn on one photo from one frame. Every frame shows every stroke on that photo,
-- live over realtime. points are fractions of the photo ([[x, y], ...]), so a stroke stays on the same
-- spot of the photo whichever way a frame stands. A frame adds strokes as itself and removes only its
-- own (undo).
create table public.frame_strokes (
  id              uuid primary key default gen_random_uuid(),
  attachment_guid text not null references public.frame_media (attachment_guid) on delete cascade,
  author          uuid not null default auth.uid(),
  tool            text not null check (tool in ('crayon', 'marker')),
  color           text not null check (color ~ '^#[0-9a-f]{6}$'),
  size            real not null check (size > 0 and size <= 0.2),
  points          jsonb not null check (jsonb_typeof(points) = 'array'),
  created_at      timestamptz not null default now()
);
create index frame_strokes_photo on public.frame_strokes (attachment_guid, created_at);

alter table public.frame_strokes enable row level security;
revoke all on public.frame_strokes from anon, authenticated;
grant select, insert, delete on public.frame_strokes to authenticated;
create policy frame_strokes_read on public.frame_strokes
  for select to authenticated using (public.is_frame());
create policy frame_strokes_add on public.frame_strokes
  for insert to authenticated with check (public.is_frame() and author = auth.uid());
create policy frame_strokes_remove on public.frame_strokes
  for delete to authenticated using (public.is_frame() and author = auth.uid());

-- A delete reaches frames over realtime with the old row's id only (RLS), which is all they need.
alter publication supabase_realtime add table public.frame_strokes;
