-- Non-Local Frame: how long each photo stays up, set on the admin frame for every frame (non-local-frame docs/admin.md,
-- Date and timing). slot_s is every ordinary photo (30 minutes), holiday_slot_s each holiday image (5 minutes). Slots
-- run on the clock from the top of the hour, so a length must divide an hour evenly.
alter table public.frame_clock
  add column slot_s integer not null default 1800 check (slot_s between 60 and 3600 and 3600 % slot_s = 0),
  add column holiday_slot_s integer not null default 300
    check (holiday_slot_s between 60 and 3600 and 3600 % holiday_slot_s = 0);

create or replace function public.frame_set_slots(normal_s integer, holiday_s integer) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set slot_s = normal_s, holiday_slot_s = holiday_s, updated_at = now(),
         updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
end $$;

revoke all on function public.frame_set_slots(integer, integer) from public, anon;
grant execute on function public.frame_set_slots(integer, integer) to authenticated;
