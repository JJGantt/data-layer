-- Non-Local Frame: every special day's menu and targets in the admin gallery (non-local-frame docs/holidays.md
-- § One pipeline). A target can be turned off without losing its weight (`off`); every researched day's idea menu
-- is kept in frame_holiday_menus, written by the Mac's request worker from faces/days_research, read by the gallery.
alter table public.frame_holiday_weights add column off boolean not null default false;

-- Sets several targets at once: [{grp, key, weight?, off?}, ...]; a field left out keeps what the row has
-- (a new row's weight is 10, its off false).
create or replace function public.frame_set_holiday_weights(holiday text, weights jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare
  w jsonb;
  n int := 0;
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  for w in select value from jsonb_array_elements(frame_set_holiday_weights.weights) loop
    insert into public.frame_holiday_weights as t (holiday, grp, key, weight, off, updated_at)
    values (frame_set_holiday_weights.holiday, w ->> 'grp', w ->> 'key', coalesce((w ->> 'weight')::numeric, 10),
            coalesce((w ->> 'off')::boolean, false), now())
    on conflict (holiday, grp, key) do update
      set weight = coalesce((w ->> 'weight')::numeric, t.weight),
          off = coalesce((w ->> 'off')::boolean, t.off),
          updated_at = now();
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.frame_set_holiday_weights(text, jsonb) from public, anon;
grant execute on function public.frame_set_holiday_weights(text, jsonb) to authenticated;

create table public.frame_holiday_menus (
  holiday text primary key,          -- the day's name as the calendar has it, the same name its versions carry
  date text not null,                -- MM-DD
  kind text not null,                -- family, main or fun
  summary text not null,
  ideas jsonb not null,              -- [{key, kind, bold, idea, suits}], the research menu less the kinds not made
  updated_at timestamptz not null default now()
);
alter table public.frame_holiday_menus enable row level security;
revoke all on public.frame_holiday_menus from anon, authenticated;
grant select on public.frame_holiday_menus to authenticated;
create policy frame_holiday_menus_admin_read on public.frame_holiday_menus
  for select to authenticated
  using (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true');
