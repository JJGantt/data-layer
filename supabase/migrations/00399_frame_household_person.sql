-- Non-Local Frame: whose sign-in each frame_households row is, so the frames and the phones can name who drew on a photo
-- (non-local-frame docs/software.md § Who drew what). A person's phone carries its player id (p-<name>) in its sign-in's
-- app_metadata, which no client can read of another; a frame's own sign-in and the shared web page's have none and stay
-- null. Filled here on every insert, so nothing that makes a sign-in has to send it.
alter table public.frame_households add column person text;

create function public.frame_households_person()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  new.person := (select u.raw_app_meta_data->>'person' from auth.users u where u.id = new.user_id);
  return new;
end $$;
revoke all on function public.frame_households_person() from public, anon, authenticated;
create trigger frame_households_person before insert on public.frame_households
  for each row execute function public.frame_households_person();

update public.frame_households h set person = u.raw_app_meta_data->>'person'
  from auth.users u where u.id = h.user_id;
