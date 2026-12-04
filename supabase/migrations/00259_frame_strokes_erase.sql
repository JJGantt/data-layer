-- Family frames: the eraser removes any frame's stroke, so every frame may delete any stroke (undo still
-- chooses only its own in the app).
drop policy frame_strokes_remove on public.frame_strokes;
create policy frame_strokes_remove on public.frame_strokes
  for delete to authenticated using (public.is_frame());
