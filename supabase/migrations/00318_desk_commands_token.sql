-- A desk command carries the token its writer signed (voice-pipeline orchestrator/src/desksign.js): the
-- session hosts act only on a row whose token verifies. Unique, so one token cannot sign two rows.
alter table public.desk_commands add column if not exists token text;
create unique index if not exists desk_commands_token_key on public.desk_commands (token);
