-- lobby_races rows carry the hub's signature over their door (status-hub lib/rowsign.js). Every race is
-- started by the hub (the data MCP asks it through POST /api/lobby/open); the hub and the Mac's iMessage
-- sender (src/lobby.ts) act only on a signed one. Unique, so a token is used once.
alter table public.lobby_races add column if not exists token text;
create unique index if not exists lobby_races_token on public.lobby_races (token);
