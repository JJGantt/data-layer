-- Non-Local Frame: the one photo all frames currently display. Keeping the latest choice in Postgres lets a
-- frame recover after missing a realtime update or reconnecting; the frames still use their shared clock for
-- scheduled :00/:30 changes. `id` has one legal value, true, so there can be only one shared display row.
create table public.frame_display (
  id         boolean primary key default true check (id),
  guid       text not null,
  kind       text not null check (kind in ('arrival', 'swipe', 'resume')),
  slot       bigint not null,
  expires_at timestamptz,
  updated_by uuid not null default auth.uid(),
  updated_at timestamptz not null default now()
);

create function public.frame_display_stamp() returns trigger
language plpgsql as $$
begin
  new.updated_by := auth.uid();
  new.updated_at := now();
  return new;
end;
$$;
create trigger frame_display_stamp
before insert or update on public.frame_display
for each row execute function public.frame_display_stamp();

alter table public.frame_display enable row level security;
revoke all on public.frame_display from anon, authenticated;
grant select, insert, update on public.frame_display to authenticated;
create policy frame_display_read on public.frame_display
  for select to authenticated using (public.is_frame());
create policy frame_display_write on public.frame_display
  for insert to authenticated with check (public.is_frame() and updated_by = auth.uid());
create policy frame_display_update on public.frame_display
  for update to authenticated using (public.is_frame())
  with check (public.is_frame() and updated_by = auth.uid());

alter publication supabase_realtime add table public.frame_display;
