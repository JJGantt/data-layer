-- Non-Local Frame (non-local-frame docs/captions.md § Matching texts to photos): the family thread's texts
-- and tapbacks, each matched to the photo it is about. The Mac watcher inserts every new text and every
-- tapback on a photo post (guid is the claim, as attachment_guid is for frame_media), and a Claude pass
-- reads each text against the stored descriptions of the posts around it and writes what it is:
--   role     caption (the sender's own caption for a post sent without one), reply (about a photo), other
--   post_guid / attachment_guid   the post (frame_media.message_guid) and the photo it is about; a reply to
--            the whole post has no attachment_guid
--   picked   one of the one or two replies kept for the post
-- A tapback is kind 'reaction', its target fixed by chat.db, so it is never matched by the model.
create table public.frame_messages (
  guid             text primary key,
  sent_at          timestamptz not null,
  sender           text,
  kind             text not null check (kind in ('text', 'reaction')),
  text             text,
  reaction         text,
  target_guid      text,
  target_part      int,
  post_guid        text,
  attachment_guid  text,
  role             text check (role in ('caption', 'reply', 'other')),
  picked           boolean not null default false,
  why              text,
  matched_at       timestamptz,
  claimed_by       text not null,
  created_at       timestamptz not null default now()
);

create index frame_messages_sent on public.frame_messages (sent_at);
create index frame_messages_post on public.frame_messages (post_guid) where post_guid is not null;

alter table public.frame_messages enable row level security;
revoke all on public.frame_messages from anon, authenticated;
grant select on public.frame_messages to authenticated;
create policy frame_messages_frames_read on public.frame_messages
  for select to authenticated
  using (public.is_frame() and post_guid is not null);

alter publication supabase_realtime add table public.frame_messages;

-- A caption filled in from a text (the frame_messages guid it came from), so a later pass can tell its own
-- caption from the one the photo was sent with, and change or clear only its own.
alter table public.frame_media add column caption_message text;
