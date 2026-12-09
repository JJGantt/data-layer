-- door_commands rows carry the hub's signature (status-hub lib/rowsign.js; door/hubsig.py). The commander
-- acts only on a row whose token verifies, and a token can be used once, so a token read off one row
-- cannot be copied into another.
alter table public.door_commands add column if not exists token text;
create unique index if not exists door_commands_token on public.door_commands (token);
