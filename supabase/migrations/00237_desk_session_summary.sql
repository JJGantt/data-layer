-- One or two sentences an incident agent writes about what is broken (health responder `ops summary`).
-- The hub's session lists show it on an incident row in place of the agent's last reply.
alter table desk_sessions add column if not exists summary text;
