-- Non-Local Frame: whether the frames show a photo sent today as sent or as its styled version (its holiday version for
-- the date), set on the admin frame for every frame next to the slot lengths and the arrival hold (non-local-frame
-- docs/admin.md, Date and timing; docs/holidays.md, Photos sent today). The version is made either way.
alter table public.frame_clock
  add column arrivals text not null default 'styled' check (arrivals in ('styled', 'as_sent'));

drop function if exists public.frame_set_slots(integer, integer, integer);

-- hold_s and arrivals null keep them as they are, so a frame that sends only the older arguments still works.
create or replace function public.frame_set_slots(normal_s integer, holiday_s integer, hold_s integer default null,
                                                  arrivals text default null)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set slot_s = normal_s, holiday_slot_s = holiday_s, arrival_hold_s = coalesce(hold_s, arrival_hold_s),
         arrivals = coalesce(frame_set_slots.arrivals, frame_clock.arrivals),
         updated_at = now(), updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
end $$;

revoke all on function public.frame_set_slots(integer, integer, integer, text) from public, anon;
grant execute on function public.frame_set_slots(integer, integer, integer, text) to authenticated;
