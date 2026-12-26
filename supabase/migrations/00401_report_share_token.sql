-- A report anyone holding its link can read, with no hub sign-in (status-hub docs/HUB-INTERNALS.md §6c,
-- GET /shared/:token). Null, the default, is private; clearing it closes the link.
alter table public.reports add column share_token text unique check (share_token ~ '^[A-Za-z0-9_-]{22,64}$');
