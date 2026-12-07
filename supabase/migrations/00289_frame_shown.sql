-- Non-Local Frame: the photo each frame has on screen (non-local-frame docs/software.md, In sync). One row per frame,
-- written by that frame through frame_set_shown each time a transition lands; every frame hears the others over
-- postgres_changes and reports to the ops responder when frames that should agree (none apart: baby mode, the admin
-- frame browsing) stay on different photos.
create table public.frame_shown (
  frame      text primary key,
  guid       text not null,
  apart      boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.frame_shown enable row level security;
revoke all on public.frame_shown from anon, authenticated;
grant select on public.frame_shown to authenticated;
create policy frame_shown_read on public.frame_shown
  for select to authenticated using (public.is_frame());

-- A frame's own row only: the name comes from its token (app_metadata.frame). A caller with no frame name (a phone)
-- writes nothing.
create or replace function public.frame_set_shown(g text, a boolean) returns void
language plpgsql security definer set search_path = public as $$
declare f text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  if f = '' then return; end if;
  insert into public.frame_shown (frame, guid, apart, updated_at) values (f, g, a, now())
  on conflict (frame) do update set guid = excluded.guid, apart = excluded.apart, updated_at = now();
end $$;

revoke all on function public.frame_set_shown(text, boolean) from public, anon;
grant execute on function public.frame_set_shown(text, boolean) to authenticated;

alter publication supabase_realtime add table public.frame_shown;
