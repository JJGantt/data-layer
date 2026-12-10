-- Non-Local Frame: a guest's picture (non-local-frame docs/games.md § A guest's picture).
-- The guest page uploads a photo through the emulator server, which cuts the card face at once and writes the photo,
-- its close crop and the face to storage under guests/<guest uuid>/, then inserts or resets this row as pending. A
-- worker (non-local-frame faces/guest_pictures.py) hears it over realtime, claims it (pending -> claimed, a write only
-- one machine wins), makes the crowned circle through the image model and marks it ready, or failed with the error.
-- Only the service role reads or writes it: no frame user, guest or anon has any access.
create table public.frame_guest_pictures (
  guest_uuid   uuid primary key,
  session_id   uuid not null references public.frame_guest_games (id) on delete cascade,
  face_box     jsonb not null,                -- the guest's face in close.jpg, [x0, y0, x1, y1] as fractions
  status       text not null default 'pending' check (status in ('pending', 'claimed', 'ready', 'failed')),
  claimed_by   text,
  claimed_at   timestamptz,
  error        text,
  created_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create index frame_guest_pictures_status on public.frame_guest_pictures (status, created_at);

alter table public.frame_guest_pictures enable row level security;
revoke all on public.frame_guest_pictures from anon, authenticated;

alter publication supabase_realtime add table public.frame_guest_pictures;
