-- What fired a lobby approach (status-hub docs/DOOR.md § Lobby approach): `gps`, the phone's walk toward the
-- door, or `steps`, its barometer seeing him climb the entrance steps, a second race in case the first missed.
alter table lobby_approaches add column trigger text not null default 'gps' check (trigger in ('gps', 'steps'));
