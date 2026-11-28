-- Front-door lock and unlock over Bluetooth (status-hub docs/DOOR.md § Bluetooth commands). The hub writes
-- a row; a door listener near the lock (door/listener.py on the Mac or the Pi) claims it by setting
-- claimed_by where it is null, sends the command over Bluetooth and writes the result. A row nobody
-- claims within the hub's window is claimed by the hub itself as 'cloud' and sent through the SwitchBot
-- cloud, so the one write that wins the claim is the one that acts.
create table door_commands (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  want text not null check (want in ('locked', 'unlocked')),
  reason text,
  claimed_by text,
  claimed_at timestamptz,
  done_at timestamptz,
  ok boolean,
  ms integer,          -- the claimer's own time from claim to the lock confirming
  error text
);
create index door_commands_at on door_commands (at);
alter table door_commands enable row level security;
alter publication supabase_realtime add table door_commands;
