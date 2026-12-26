-- Jared's texts as a Mac's Messages received them, so they can be read while no Mac holding the history is awake, and
-- the texts to be sent from there (README § Texts). Written by messages-mcp's texts.py on the rented Mac, as `texts-mac`.
create table public.texts (
  guid         text primary key,          -- Messages' own id of the message, the same on every device
  thread       text not null,             -- the other side's number or email, or a group's identifier on that Mac
  thread_name  text,                      -- a group's name, or the contact's
  is_group     boolean not null default false,
  handle       text,                      -- who sent it; null for his own
  sender_name  text,
  is_from_me   boolean not null,
  body         text,
  attachments  jsonb not null default '[]',   -- [{type, name}]; the files themselves are not kept
  reaction     text,                      -- a tapback's kind; `-kind` when it was taken back
  reacts_to    text,
  service      text,
  sent_at      timestamptz not null,
  stored_by    text not null,
  stored_at    timestamptz not null default now()
);
create index texts_sent_at on public.texts (sent_at desc);
create index texts_thread on public.texts (thread, sent_at desc);
alter table public.texts enable row level security;

create table public.text_sends (
  id          uuid primary key default gen_random_uuid(),
  to_handle   text not null,
  body        text not null check (length(body) between 1 and 5000),
  created_at  timestamptz not null default now(),
  claimed_by  text,
  claimed_at  timestamptz,
  status      text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'delivered', 'failed', 'unconfirmed', 'expired')),
  detail      text,
  finished_at timestamptz
);
alter table public.text_sends enable row level security;
alter publication supabase_realtime add table public.text_sends;

-- Client roles hold nothing here but what the login below needs. It adds texts and can read back only their guids,
-- which skipping one already there takes (ON CONFLICT reads the column it compares), never what one says; it reads
-- the sends and records what became of them, and can neither add one nor change who it goes to or what it says.
revoke all on public.texts, public.text_sends from anon, authenticated;
grant insert on public.texts to authenticated;
create policy svc_texts_mac_add on public.texts for insert to authenticated
  with check (public.is_service('texts-mac'));
grant select (guid) on public.texts to authenticated;
create policy svc_texts_mac_guids on public.texts for select to authenticated
  using (public.is_service('texts-mac'));
grant select on public.text_sends to authenticated;
grant update (claimed_by, claimed_at, status, detail, finished_at) on public.text_sends to authenticated;
create policy svc_texts_mac_read on public.text_sends for select to authenticated
  using (public.is_service('texts-mac'));
create policy svc_texts_mac_update on public.text_sends for update to authenticated
  using (public.is_service('texts-mac')) with check (public.is_service('texts-mac'));
