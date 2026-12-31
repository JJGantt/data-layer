-- Non-Local Frame: a photo judged not for the frames after it arrived (faces/tag.py marks it excluded) lets its hold go,
-- the same as one taken off (00385). The devices drop such a photo, so a hold left on it keeps them on one picture.
drop trigger if exists frame_media_removed_let_go on public.frame_media;
create constraint trigger frame_media_removed_let_go after update on public.frame_media
  deferrable initially deferred for each row
  when (old.status = 'ready' and new.status in ('removed', 'excluded')) execute function public.frame_removed_let_go();
