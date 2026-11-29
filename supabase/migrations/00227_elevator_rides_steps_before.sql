-- The elevator detector's walk-rise-walk rule (status-hub docs/DOOR.md § Elevator unlock): the exact steps
-- in the minutes before a climb, and the outcomes for a climb that was not a ride and a ride with the
-- elevator switch off.
alter table elevator_rides add column steps_before integer;
alter table elevator_rides drop constraint elevator_rides_outcome_check;
alter table elevator_rides add constraint elevator_rides_outcome_check
  check (outcome in ('unlocked', 'already_unlocked', 'unlock_failed', 'no_exit', 'no_ride', 'down', 'not_ride', 'disabled'));
