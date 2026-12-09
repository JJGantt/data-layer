-- Non-Local Frame: a short code for every holiday version (non-local-frame docs/admin.md § Gallery, Info), so Jared
-- can name one out loud ("version F2B7") while looking at the admin gallery, and a session can look it up with
-- everything about how it was made (prompt, casting). Four characters from an alphabet without look-alikes
-- (no 0/O, 1/I/L), unique, assigned on insert.
alter table public.frame_holiday_media add column code text unique;

create or replace function public.frame_holiday_media_new_code() returns text
language plpgsql as $$
declare
  alphabet constant text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  c text;
begin
  loop
    c := '';
    for i in 1..4 loop
      c := c || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
    end loop;
    exit when not exists (select 1 from public.frame_holiday_media where code = c);
  end loop;
  return c;
end $$;

create or replace function public.frame_holiday_media_set_code() returns trigger
language plpgsql as $$
begin
  if new.code is null then
    new.code := public.frame_holiday_media_new_code();
  end if;
  return new;
end $$;

create trigger frame_holiday_media_code before insert on public.frame_holiday_media
  for each row execute function public.frame_holiday_media_set_code();

do $$
declare r record;
begin
  for r in select guid from public.frame_holiday_media where code is null order by created_at loop
    update public.frame_holiday_media set code = public.frame_holiday_media_new_code() where guid = r.guid;
  end loop;
end $$;

alter table public.frame_holiday_media alter column code set not null;
