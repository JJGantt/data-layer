-- Non-Local Frame games (non-local-frame docs/games.md): a frame user may play for more than one household,
-- so a test device can switch between them. A real frame has one row; the phone emulator has all four and
-- picks which it plays as (its household switcher).

alter table public.frame_households drop constraint frame_households_pkey;
alter table public.frame_households add primary key (user_id, household);

-- The test set-up: the Pi on the bench is Jared's frame; the phone emulator can be any of the four; the
-- Mac's development frame plays for nobody (it only watches). Other frame users (the companion app's) keep
-- their rows.
delete from public.frame_households where user_id in (select id from auth.users where email in (
  'frame-pi-bench@frames.non-local-frame.local', 'frame-emulator@frames.non-local-frame.local',
  'frame-mac-dev@frames.non-local-frame.local'));
insert into public.frame_households (user_id, household)
select u.id, v.h from (values
  ('frame-pi-bench@frames.non-local-frame.local', 'jared'),
  ('frame-emulator@frames.non-local-frame.local', 'jared'),
  ('frame-emulator@frames.non-local-frame.local', 'slyter'),
  ('frame-emulator@frames.non-local-frame.local', 'gantt'),
  ('frame-emulator@frames.non-local-frame.local', 'nash')) as v(email, h)
join auth.users u on u.email = v.email;
