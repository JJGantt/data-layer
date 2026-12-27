-- A lobby approach can also be `car` (status-hub docs/DOOR.md § Lobby approach): the walk to the main door from
-- where he parked.
alter table lobby_approaches drop constraint lobby_approaches_trigger_check;
alter table lobby_approaches add constraint lobby_approaches_trigger_check check (trigger in ('gps', 'car', 'steps'));
