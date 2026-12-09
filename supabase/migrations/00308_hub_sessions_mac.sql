-- A hub session row proves itself with a MAC only the hub can make.
--
-- `secret_sha256` was a plain hash, so anyone holding the service key could insert a row for a secret of
-- their choosing and sign in to the hub with it. `secret_mac` is HMAC-SHA256 over that hash, keyed by
-- the hub's own HUB_SIGNING_KEY (a Fly secret on jared-status-hub, held nowhere else), so a row written
-- without the key never matches. The hub reads only `secret_mac`; `secret_sha256` goes in a later
-- migration once the hub no longer writes it.
alter table public.hub_sessions add column if not exists secret_mac text;
alter table public.hub_sessions alter column secret_sha256 drop not null;
