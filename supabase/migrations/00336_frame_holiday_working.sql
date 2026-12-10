-- Non-Local Frame: which photos have a holiday version being made right now, for every frame (non-local-frame
-- docs/holidays.md § Holiday mode on the frames, the present button's ring). frame_holiday_requests is readable by the
-- admin frame only, so this table carries just the two columns the frames need: one row per photo and holiday with
-- a request pending or claimed. A trigger on frame_holiday_requests keeps it, so it is exactly the open requests.

create table public.frame_holiday_working (
  source_guid text not null,
  holiday     text not null,
  primary key (source_guid, holiday)
);
alter table public.frame_holiday_working enable row level security;
revoke all on public.frame_holiday_working from anon, authenticated;
grant select on public.frame_holiday_working to authenticated;
create policy frame_holiday_working_frames_read on public.frame_holiday_working
  for select to authenticated using (public.is_frame());

create or replace function public.frame_holiday_working_set(s text, h text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.frame_holiday_requests q
              where q.source_guid = s and q.holiday = h and q.status in ('pending', 'claimed')) then
    insert into public.frame_holiday_working values (s, h) on conflict do nothing;
  else
    delete from public.frame_holiday_working w where w.source_guid = s and w.holiday = h;
  end if;
end $$;
revoke all on function public.frame_holiday_working_set(text, text) from public, anon, authenticated;

create or replace function public.frame_holiday_working_sync() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    perform public.frame_holiday_working_set(old.source_guid, old.holiday);
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    perform public.frame_holiday_working_set(new.source_guid, new.holiday);
  end if;
  return null;
end $$;

create trigger frame_holiday_working_sync after insert or update or delete on public.frame_holiday_requests
  for each row execute function public.frame_holiday_working_sync();

insert into public.frame_holiday_working
select distinct source_guid, holiday from public.frame_holiday_requests where status in ('pending', 'claimed')
on conflict do nothing;

alter publication supabase_realtime add table public.frame_holiday_working;
