-- A session that asks to MOVE ITSELF (transfer_session naming its own row) is not closed on the spot:
-- the request is the tool call it is making, and closing it then cuts that call off, which Claude Code
-- records as the user rejecting it ("STOP what you are doing"), and the process can answer that with one
-- more turn on the old machine before it exits. The data MCP stamps this instead ({ to, show, at }), and
-- the session's host (voice-pipeline orchestrator/src/deskSessions.js on the Mac, pi-desk on the Pi and
-- Fly) moves it once a turn that ended after `at` has been published, restarting its turn there.
alter table public.desk_sessions
  add column if not exists move_after_turn jsonb;
