-- A mark on a picture makes that exact picture live on every device (non-local-frame docs/software.md § What is live,
-- rule 2): a stroke stored (frame, phone or guest) holds it frame_clock.draw_hold_s, a reaction react_hold_s
-- (00381 frame_mark). A mark is never lost to its hold failing: that is a warning here, and the device that made the
-- mark reports finding no hold for it.
create or replace function public.frame_stroke_marks() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  perform public.frame_mark(new.attachment_guid, (select draw_hold_s from public.frame_clock where id), true);
  return null;
exception when others then
  raise warning 'frame_stroke_marks: % on %: %', new.id, new.attachment_guid, sqlerrm;
  return null;
end $$;
revoke all on function public.frame_stroke_marks() from public, anon, authenticated;
drop trigger if exists frame_stroke_marks on public.frame_strokes;
create trigger frame_stroke_marks after insert on public.frame_strokes
  for each row execute function public.frame_stroke_marks();

create or replace function public.frame_reaction_marks() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  perform public.frame_mark(coalesce(new.version_guid, new.attachment_guid),
                            (select react_hold_s from public.frame_clock where id), false);
  return null;
exception when others then
  raise warning 'frame_reaction_marks: % on %: %', new.id, coalesce(new.version_guid, new.attachment_guid), sqlerrm;
  return null;
end $$;
revoke all on function public.frame_reaction_marks() from public, anon, authenticated;
drop trigger if exists frame_reaction_marks on public.frame_reactions;
create trigger frame_reaction_marks after insert on public.frame_reactions
  for each row execute function public.frame_reaction_marks();
