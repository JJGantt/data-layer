-- Non-Local Frame (non-local-frame docs/captions.md § Live texts on the frames): every text of the family thread
-- shows on the frames as it arrives. Frames read the family thread's text rows (the reply rows they could read
-- already stay readable through frame_messages_frames_read); a test thread's texts stay off them.
create policy frame_messages_frames_read_texts on public.frame_messages
  for select to authenticated
  using (public.is_frame() and kind = 'text' and chat = 'chat81956748488973819');

-- A text waits on a frame until every photo and video sent before it is on that frame's screen. Frames read only
-- ready rows, so this says which family rows sent in the ten minutes before a text exist and how far each has got,
-- the ones still being processed included.
create or replace function public.frame_media_before(t timestamptz)
returns table (attachment_guid text, sent_at timestamptz, status text)
language sql stable security definer set search_path = public as $$
  select m.attachment_guid, m.sent_at, m.status
  from public.frame_media m
  where public.is_frame()
    and m.chat = 'chat81956748488973819'
    and m.sent_at < t and m.sent_at >= t - interval '10 minutes'
    and m.attachment_guid not like 'import-%'
$$;
revoke all on function public.frame_media_before(timestamptz) from public, anon;
grant execute on function public.frame_media_before(timestamptz) to authenticated;
