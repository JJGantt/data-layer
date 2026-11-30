-- The lobby approach unlock (status-hub docs/DOOR.md § Lobby approach): every time the phone decided he
-- would reach a lobby door within the race's lead time, whether it opened the door (lobby mode on) or only
-- recorded it (mode off, the dry run). `race_id` is the lobby race it started, null in a dry run.
create table lobby_approaches (
  id bigint generated always as identity primary key,
  at timestamptz not null,
  door text not null check (door in ('main', 'north', 'south')),
  live boolean not null,
  race_id uuid references lobby_races(id),
  distance_m real not null,
  speed_mps real not null,
  eta_s real not null,
  lead_s real not null,
  accuracy_m real,
  lat double precision,
  lng double precision,
  error text,
  created_at timestamptz not null default now()
);
create index lobby_approaches_at on lobby_approaches (at desc);
