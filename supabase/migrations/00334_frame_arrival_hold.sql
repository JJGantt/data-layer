-- Non-Local Frame: how long a newly arrived photo stays on screen before the rotation resumes, set on the admin frame
-- for every frame next to the slot lengths (non-local-frame docs/admin.md, Date and timing). The hold then runs on to
-- the next slot boundary of the interval in use (frame/slideshow.py hold_wait). 20 minutes to start.
alter table public.frame_clock
  add column arrival_hold_s integer not null default 1200 check (arrival_hold_s between 60 and 7200);

drop function if exists public.frame_set_slots(integer, integer);

-- hold_s null keeps the hold as it is, so a frame that sends only the two slot lengths still works.
create or replace function public.frame_set_slots(normal_s integer, holiday_s integer, hold_s integer default null)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set slot_s = normal_s, holiday_slot_s = holiday_s, arrival_hold_s = coalesce(hold_s, arrival_hold_s),
         updated_at = now(), updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
end $$;

revoke all on function public.frame_set_slots(integer, integer, integer) from public, anon;
grant execute on function public.frame_set_slots(integer, integer, integer) to authenticated;
