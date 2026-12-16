-- Non-Local Frame: how long every frame showing a photo stays on it after a stroke is drawn on it (non-local-frame
-- docs/software.md § Drawing holds the photo), set on the admin frame next to the arrival hold.
alter table public.frame_clock
  add column draw_hold_s integer not null default 300 check (draw_hold_s between 60 and 7200);

drop function if exists public.frame_set_slots(integer, integer, integer, text);

-- hold_s, arrivals and draw_hold_s null keep them as they are, so a frame that sends only the older arguments still works.
create or replace function public.frame_set_slots(normal_s integer, holiday_s integer, hold_s integer default null,
                                                  arrivals text default null, draw_hold_s integer default null)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set slot_s = normal_s, holiday_slot_s = holiday_s, arrival_hold_s = coalesce(hold_s, arrival_hold_s),
         arrivals = coalesce(frame_set_slots.arrivals, frame_clock.arrivals),
         draw_hold_s = coalesce(frame_set_slots.draw_hold_s, frame_clock.draw_hold_s),
         updated_at = now(), updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
end $$;

revoke all on function public.frame_set_slots(integer, integer, integer, text, integer) from public, anon;
grant execute on function public.frame_set_slots(integer, integer, integer, text, integer) to authenticated;
