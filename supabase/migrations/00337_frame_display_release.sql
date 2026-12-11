-- Non-Local Frame: a `release` on the shared display ends the hold every frame is in and puts them on the slot's
-- photo (non-local-frame docs/frame-updates.md § Unboxing mode: turning holiday on during the unboxing).
alter table public.frame_display drop constraint frame_display_kind_check;
alter table public.frame_display add constraint frame_display_kind_check
  check (kind in ('arrival', 'swipe', 'resume', 'release'));
