-- Non-Local Frame: the frame watcher follows more than one iMessage thread at once (the family thread, and
-- Jared's thread with himself for tests), so every stored photo and text records which thread it came from, by
-- chat.db's chat_identifier. Matching texts to photos stays inside one thread (non-local-frame docs/software.md,
-- The watcher). Rows that are not from a thread (imports, holiday pictures) are the family thread's.
alter table public.frame_media add column if not exists chat text not null default 'chat81956748488973819';
alter table public.frame_messages add column if not exists chat text not null default 'chat81956748488973819';
create index if not exists frame_media_chat_sent on public.frame_media (chat, sent_at);
create index if not exists frame_messages_chat_sent on public.frame_messages (chat, sent_at);
