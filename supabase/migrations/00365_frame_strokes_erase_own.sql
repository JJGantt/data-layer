-- Family frames: the eraser removes only the strokes a frame drew itself (with its phone, signed in as the same
-- user); another frame's drawing cannot be deleted.
drop policy frame_strokes_remove on public.frame_strokes;
create policy frame_strokes_remove on public.frame_strokes
  for delete to authenticated using (public.is_frame() and author = auth.uid());
