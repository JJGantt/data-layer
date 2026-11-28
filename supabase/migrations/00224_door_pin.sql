-- PIN unlock by text or email (status-hub docs/DOOR.md § PIN by text or email). One row per message the
-- Mac's text watcher or the Gmail watcher handed the hub whose whole content was digits. The PIN itself
-- is never stored: the hub keeps keyed hashes (app_settings.door_pins) and records only what happened.
create table door_pin_messages (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  source text not null check (source in ('imessage', 'email')),
  message_id text not null,
  sender text,
  -- lobby / front: the PIN for that door; wrong: digits that match neither; locked: arrived while the
  -- feature was locked out; failed: matched but the door command failed.
  outcome text not null check (outcome in ('lobby', 'front', 'wrong', 'locked', 'failed')),
  unique (source, message_id)
);
alter table door_pin_messages enable row level security;
