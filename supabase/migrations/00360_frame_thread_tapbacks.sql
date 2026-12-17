-- Non-Local Frame (non-local-frame docs/captions.md § Thread tapbacks): a tapback given in the family thread shows on
-- the frames, on its photo, for the rest of the Eastern day it was given. Frames read the family thread's tapback
-- rows as they read its texts (00353); a test thread's stay off them.
create policy frame_messages_frames_read_tapbacks on public.frame_messages
  for select to authenticated
  using (public.is_frame() and kind = 'reaction' and chat = 'chat81956748488973819');
