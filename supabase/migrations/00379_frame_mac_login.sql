-- The rented Mac's own sign-in (non-local-frame docs/rented-mac.md; README § Service logins): the photo watcher and the
-- holiday picture maker reach the frame's tables they work on and the non-local-frame bucket, and nothing else.
do $$
declare
  g text[];
begin
  foreach g slice 1 in array array[
    ['frame_media',            'select, insert, update'],
    ['frame_messages',         'select, insert, update, delete'],
    ['frame_holiday_media',    'select, insert, update'],
    ['frame_holiday_requests', 'select, insert, update, delete'],
    ['frame_holiday_menus',    'select, insert, update'],
    ['frame_holiday_pipeline', 'select, insert, update'],
    ['frame_holiday_weights',  'select, insert, update'],
    ['frame_date_lists',       'select, insert, update'],
    ['frame_holiday_matches',  'insert'],
    ['frame_timings',          'insert'],
    ['frame_clock',            'select']]
  loop
    declare verb text;
    begin
      execute format('grant %s on public.%I to authenticated', g[2], g[1]);
      foreach verb in array string_to_array(g[2], ', ') loop
        execute format('create policy %I on public.%I for %s to authenticated %s %s',
          'svc_frame_mac_' || verb, g[1], verb,
          case when verb <> 'insert' then 'using (public.is_service(''frame-mac''))' else '' end,
          case when verb in ('insert', 'update') then 'with check (public.is_service(''frame-mac''))' else '' end);
      end loop;
    end;
  end loop;
end $$;

-- Its one row in worker_presence, which every worker shares.
grant select, insert, update on public.worker_presence to authenticated;
create policy svc_frame_mac_presence on public.worker_presence for all to authenticated
  using (public.is_service('frame-mac') and worker = 'frame-holiday-requests')
  with check (public.is_service('frame-mac') and worker = 'frame-holiday-requests');

create policy svc_frame_mac_read on storage.objects for select to authenticated
  using (bucket_id = 'non-local-frame' and public.is_service('frame-mac'));
create policy svc_frame_mac_add on storage.objects for insert to authenticated
  with check (bucket_id = 'non-local-frame' and public.is_service('frame-mac'));
create policy svc_frame_mac_replace on storage.objects for update to authenticated
  using (bucket_id = 'non-local-frame' and public.is_service('frame-mac'))
  with check (bucket_id = 'non-local-frame' and public.is_service('frame-mac'));

-- As 00349, for the service key and now this login; any other signed-in user gets no rows.
create or replace function public.frame_shown_versions(since timestamptz)
returns table (guid text, holiday text, idea text, occasion text, first_at timestamptz)
language sql stable security definer set search_path = public as $$
  select m.guid::text, m.holiday, m.casting ->> 'idea', m.casting ->> 'occasion', min(l.at)
    from public.frame_shown_log l
    join public.frame_holiday_media m on m.guid::text = l.guid
   where l.at >= since
     and (coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' or public.is_service('frame-mac'))
     and l.device <> 'emulator' and l.device not like 'phone-%' and l.device not like 'app:%'
   group by 1, 2, 3, 4
$$;
grant execute on function public.frame_shown_versions(timestamptz) to authenticated;
