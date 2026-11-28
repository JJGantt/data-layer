-- Private journal: conversations Jared asks to keep for himself. Service role only: RLS is on with
-- no policies and every grant is revoked from the API roles, so no hub page, widget or anon/authed
-- client can read it. Not in the realtime publication.
create table private_journal (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  thread text not null,
  kind text not null check (kind in ('notes', 'transcript')),
  title text not null,
  body text not null,
  source jsonb not null default '{}'::jsonb
);
create index private_journal_thread on private_journal (thread, created_at);
alter table private_journal enable row level security;
revoke all on table private_journal from public, anon, authenticated;
