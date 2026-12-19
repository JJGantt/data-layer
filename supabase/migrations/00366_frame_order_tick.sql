-- A new play order for the holiday playing now moves the slot's photo at once (non-local-frame docs/software.md
-- § The back end chooses the photo), as a new order did when each frame picked for itself. An order for another
-- date leaves the row alone.
create or replace function public.frame_order_tick() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if pg_trigger_depth() = 1 and (select holiday from frame_slot_pick(now())) = coalesce(new.holiday, old.holiday) then
    perform frame_slot_tick(true);
  end if;
  return null;
end $$;
revoke all on function public.frame_order_tick() from public, anon, authenticated;

create trigger frame_order_tick
after insert or update or delete on public.frame_holiday_order
for each row execute function public.frame_order_tick();
