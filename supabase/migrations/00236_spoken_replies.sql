-- Spoken replies (status-hub docs/HUB-INTERNALS.md § Spoken commands).
-- A command sent through a device's speaker button / the watch's Hub Speak complication has its replies
-- read aloud on that device. `speak` records that it came that way.
alter table voice_requests add column if not exists speak boolean not null default false;
-- The voice request a relayed session reply answers: the command that dispatched the session
-- (voice-pipeline orchestrator/src/relay.js). A device that sent that command spoken reads this row
-- aloud too. Null on every other row, whose own request_id already names its command.
alter table voice_messages add column if not exists reply_to uuid;
