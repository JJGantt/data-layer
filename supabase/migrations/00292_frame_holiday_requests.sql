-- Non-Local Frame: a new holiday version of one photo, asked for from the admin gallery (non-local-frame
-- docs/admin.md § The phone, Gallery). The phone calls frame_request_holiday_version; the generator on the Mac
-- (non-local-frame faces/) hears the insert, claims the row (claimed_by, a write only one machine wins), makes the
-- version into frame_holiday_media, and marks the row done with that version's guid, or failed with the error.
-- Only admin frame users (app_metadata.admin) may ask or read; family frames never see these rows.
create table public.frame_holiday_requests (
  id uuid primary key default gen_random_uuid(),
  source_guid text not null references public.frame_media (attachment_guid),
  holiday text not null,
  requested_at timestamptz not null default now(),
  requested_by text not null default '',
  status text not null default 'pending' check (status in ('pending', 'claimed', 'done', 'failed')),
  claimed_by text,
  claimed_at timestamptz,
  finished_at timestamptz,
  version_guid text references public.frame_holiday_media (guid),
  error text
);

create index frame_holiday_requests_open on public.frame_holiday_requests (requested_at)
  where status in ('pending', 'claimed');

alter table public.frame_holiday_requests enable row level security;
revoke all on public.frame_holiday_requests from anon, authenticated;
grant select on public.frame_holiday_requests to authenticated;
create policy frame_holiday_requests_admin_read on public.frame_holiday_requests
  for select to authenticated
  using (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true');

-- Ask for a version. While one for the same photo and holiday is still open, that one is the answer: a second
-- tap does not queue a second generation.
create or replace function public.frame_request_holiday_version(source_guid text, holiday text)
returns public.frame_holiday_requests
language plpgsql security definer set search_path = public as $$
declare r public.frame_holiday_requests;
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  if coalesce(trim(holiday), '') = '' then
    raise exception 'no holiday' using errcode = '22023';
  end if;
  select * into r from public.frame_holiday_requests q
   where q.source_guid = frame_request_holiday_version.source_guid and q.holiday = frame_request_holiday_version.holiday
     and q.status in ('pending', 'claimed')
   order by q.requested_at limit 1;
  if found then return r; end if;
  insert into public.frame_holiday_requests (source_guid, holiday, requested_by)
  values (frame_request_holiday_version.source_guid, frame_request_holiday_version.holiday,
          coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', ''))
  returning * into r;
  return r;
end $$;

revoke all on function public.frame_request_holiday_version(text, text) from public, anon;
grant execute on function public.frame_request_holiday_version(text, text) to authenticated;

alter publication supabase_realtime add table public.frame_holiday_requests;
