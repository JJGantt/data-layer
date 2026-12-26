-- Non-Local Frame: one row per photo of a message, whichever Mac stores it (non-local-frame docs/rented-mac.md § Two
-- Macs in the code). Each of Jared's Macs gives the same attachment its own guid, so attachment_guid alone lets two
-- Macs store one photo twice. message_part is the attachment's place in its message, from 0, the same on every Mac;
-- null on rows from before it and on rows not from a thread, which the index leaves alone.
alter table public.frame_media add column if not exists message_part smallint;
create unique index if not exists frame_media_message_part on public.frame_media (message_guid, message_part);
notify pgrst, 'reload schema';
