-- Family frames: the paint bucket. A fill is a frame_strokes row with tool 'fill' whose points are the
-- region's outline, a list of rings ([[[x, y], ...], ...], fractions of the whole photo), found once on the
-- frame that was tapped (non-local-frame frame/qml/ink.js fillAt).
alter table public.frame_strokes drop constraint frame_strokes_tool_check;
alter table public.frame_strokes add constraint frame_strokes_tool_check
  check (tool in ('crayon', 'marker', 'glitter', 'rainbow', 'fill'));
