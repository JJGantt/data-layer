-- Non-Local Frame layout board (non-local-frame docs/software.md § The phone emulator): where Jared placed a
-- screen's elements, one row holding the board's whole saved state. Written by the board, signed in as the
-- emulator's frame user; read by the session building the screen.
create table public.frame_layouts (
  name       text primary key,
  data       jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.frame_layouts enable row level security;
revoke all on public.frame_layouts from anon, authenticated;
grant select, insert, update on public.frame_layouts to authenticated;
create policy frame_layouts_read on public.frame_layouts
  for select to authenticated using (public.is_frame());
create policy frame_layouts_add on public.frame_layouts
  for insert to authenticated with check (public.is_frame());
create policy frame_layouts_save on public.frame_layouts
  for update to authenticated using (public.is_frame()) with check (public.is_frame());
