-- A voice request carries the token its writer signed (voice-pipeline shared/voicesign.py): the voice worker
-- acts only on a row whose token verifies. Unique, so one token cannot sign two rows.
alter table public.voice_requests add column if not exists token text;
create unique index if not exists voice_requests_token_key on public.voice_requests (token);
