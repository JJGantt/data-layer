-- Family frames: glitter and rainbow pens beside crayon and marker.
alter table public.frame_strokes drop constraint frame_strokes_tool_check;
alter table public.frame_strokes add constraint frame_strokes_tool_check
  check (tool in ('crayon', 'marker', 'glitter', 'rainbow'));
