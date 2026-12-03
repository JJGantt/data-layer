-- Withings scale: weigh-ins arrive in weight_log on their own (status-hub routes/withings.js).
--
-- weight_log.source says who wrote a row ('manual' for log_weight, 'withings' for the scale), and
-- external_id is the Withings measure-group id, unique so the webhook and the hub's backstop sync can
-- both write the same reading and it lands once.
alter table weight_log add column if not exists source text not null default 'manual';
alter table weight_log add column if not exists external_id text;
create unique index if not exists weight_log_external_id on weight_log (external_id);

-- The one Withings account's OAuth tokens. Withings rotates the refresh token on every refresh, so the
-- row is rewritten each time and the old token is dead from then on. Service role only (RLS on, no
-- policy).
create table if not exists withings_auth (
  id            int primary key default 1 check (id = 1),
  userid        text not null,
  access_token  text not null,
  refresh_token text not null,
  expires_at    timestamptz not null,
  scope         text,
  -- The newest Withings "lastupdate" every reading up to has been fetched for; the backstop sync
  -- asks for everything changed since a little before it.
  synced_to     timestamptz,
  updated_at    timestamptz not null default now()
);
alter table withings_auth enable row level security;
