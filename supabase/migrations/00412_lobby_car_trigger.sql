-- A lobby approach can also be `car` (status-hub docs/DOOR.md § Lobby approach): the walk from the garage to the
-- main door, timed by the steps counted since he drove.
alter table lobby_approaches drop constraint lobby_approaches_trigger_check;
alter table lobby_approaches add constraint lobby_approaches_trigger_check check (trigger in ('gps', 'car', 'steps'));
