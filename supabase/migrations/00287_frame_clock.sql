-- Non-Local Frame: the date every frame's date logic runs under (non-local-frame docs/admin.md, Date). One row;
-- fake_date null means the real date. A frame keeps its real time of day and swaps only the date, so with
-- fake_date 2026-12-25 every frame and app page behaves as on Christmas Day until it is cleared.
--
-- Only an admin frame user (app_metadata.admin = true, the same flag as frame_remove_media) may change it, through
-- frame_set_fake_date; every frame and app user reads it and hears changes over postgres_changes.
create table public.frame_clock (
  id         boolean primary key default true check (id),
  fake_date  date,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into public.frame_clock (id) values (true);

alter table public.frame_clock enable row level security;
revoke all on public.frame_clock from anon, authenticated;
grant select on public.frame_clock to authenticated;
create policy frame_clock_read on public.frame_clock
  for select to authenticated using (public.is_frame());

create or replace function public.frame_set_fake_date(d date) returns date
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set fake_date = d, updated_at = now(),
         updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
  return d;
end $$;

revoke all on function public.frame_set_fake_date(date) from public, anon;
grant execute on function public.frame_set_fake_date(date) to authenticated;

alter publication supabase_realtime add table public.frame_clock;
