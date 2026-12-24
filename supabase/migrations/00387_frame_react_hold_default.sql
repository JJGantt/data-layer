-- Non-Local Frame: a reaction holds its picture as long as a stroke does.
alter table public.frame_clock alter column react_hold_s set default 1800;
