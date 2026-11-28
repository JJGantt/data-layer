-- Speech turned into text for typing (a session follow-up from the watch, phone or web; the chat
-- composer while photos are pending). It writes no voice_requests row, so this is where its words and
-- its clip are found: `audio.path` names the object in the voice-clips bucket. Kept 7 days, swept with
-- the clips by pi-desk's sweepRetention.
create table voice_dictations (
  id uuid primary key,
  at timestamptz not null default now(),
  source text,
  client_msg_id text,
  transcript text,
  audio jsonb
);
create index voice_dictations_at on voice_dictations (at);
alter table voice_dictations enable row level security;
