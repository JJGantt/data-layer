-- Indexes for filters that read their whole table on every call (pg_stat_statements, 2026-12-27).

-- status-hub routes/elevator.js reads the newest row and a recent window by received_at: 109 MB scanned each time.
create index if not exists home_trace_received_at on public.home_trace (received_at desc);

-- The hub reads a command's messages by request_id.
create index if not exists voice_messages_request_id on public.voice_messages (request_id) where request_id is not null;

-- A host reads the commands it claimed and left unfinished, and senders read a session's commands by payload.session.
create index if not exists desk_commands_status_claimed on public.desk_commands (status, claimed_by);
create index if not exists desk_commands_payload_session on public.desk_commands ((payload ->> 'session'));
