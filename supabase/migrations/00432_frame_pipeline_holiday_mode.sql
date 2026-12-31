-- The mirror station shows each frame's holiday mode (non-local-frame docs/mirror.md § Holiday mode) and reads it again
-- when it changes. Only the mode: the row also moves with every volume or screen change, which that page does not show.
create trigger frame_pipeline_holiday_new after insert on public.frame_household_state
  for each row execute function public.frame_pipeline_changed();
create trigger frame_pipeline_holiday after update of state, frame on public.frame_household_state
  for each row when (old.frame is distinct from new.frame
                     or old.state -> 'holidayOn' is distinct from new.state -> 'holidayOn'
                     or old.state -> 'holidayFull' is distinct from new.state -> 'holidayFull')
  execute function public.frame_pipeline_changed();
