-- Non-Local Frame: each frame's calibrations kept off its card (non-local-frame docs/software.md, Calibrations on the
-- back end): `screen` is the mat's fit (Settings > Calibration: calTop/calRight/calBottom/calLeft, panel pixels) and
-- `light` the light sensor's state (Settings > Light sensor: the sweep's table, its run, checks and both learners, as
-- halolux.py saves it). One row per frame, written by that frame through frame_set_calibration whenever either changes
-- on its card, and read by that frame alone when it starts on a card that has never held them (a new or reflashed card).
create table public.frame_calibration (
  frame      text primary key,
  screen     jsonb,
  light      jsonb,
  updated_at timestamptz not null default now()
);

alter table public.frame_calibration enable row level security;
revoke all on public.frame_calibration from anon, authenticated;
grant select on public.frame_calibration to authenticated;
-- A frame reads its own row only: the name comes from its token (app_metadata.frame).
create policy frame_calibration_own on public.frame_calibration
  for select to authenticated
  using (public.is_frame() and frame = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', ''));

-- A null argument keeps what the row has, so a frame that sends only the part that changed leaves the other alone.
create or replace function public.frame_set_calibration(s jsonb, l jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare f text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  if f = '' then return; end if;
  insert into public.frame_calibration (frame, screen, light, updated_at) values (f, s, l, now())
  on conflict (frame) do update set screen = coalesce(excluded.screen, frame_calibration.screen),
                                    light = coalesce(excluded.light, frame_calibration.light), updated_at = now();
end $$;

revoke all on function public.frame_set_calibration(jsonb, jsonb) from public, anon;
grant execute on function public.frame_set_calibration(jsonb, jsonb) to authenticated;
