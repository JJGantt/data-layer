-- Non-Local Frame: a guest's page shows the family photo the frames have on screen behind the game, the same screen
-- as everyone else's (non-local-frame docs/games.md, Invited guests). A guest has no sign-in, so it cannot hear
-- frame_shown itself: each change of the photo a frame shows (not apart: baby mode, the admin frame browsing) is
-- broadcast as `photo` on the topic of every guest session still on a screen, the topic the guest page already
-- listens on (00280). The page then reads that one photo through the emulator server's guest link.
create or replace function public.frame_shown_to_guests() returns trigger
language plpgsql security definer set search_path = public as $$
declare sid uuid;
begin
  if new.apart or (tg_op = 'UPDATE' and old.guid = new.guid and not old.apart) then
    return new;
  end if;
  for sid in
    select id from public.frame_guest_games
    where status in ('lobby', 'playing')
       or (status = 'ended' and game_id is not null and ended_at > now() - interval '1 day')
  loop
    perform realtime.send(jsonb_build_object('guid', new.guid), 'photo', 'guest-session:' || sid::text, false);
  end loop;
  return new;
end $$;

revoke all on function public.frame_shown_to_guests() from public, anon, authenticated;

create trigger frame_shown_to_guests after insert or update on public.frame_shown
  for each row execute function public.frame_shown_to_guests();
