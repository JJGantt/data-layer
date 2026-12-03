-- When the Withings account was first connected. Readings taken before it are never imported, even when
-- Withings later reports them as changed.
alter table withings_auth add column if not exists connected_at timestamptz;
