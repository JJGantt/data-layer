-- frame_shown_versions (00349, 00379) groups the log by picture before it reads frame_holiday_media, so each version's
-- large casting JSON is read once instead of once per log row. Same rows, same callers, same grants.
create or replace function public.frame_shown_versions(since timestamptz)
returns table (guid text, holiday text, idea text, occasion text, first_at timestamptz)
language sql stable security definer set search_path = public as $$
  select m.guid::text, m.holiday, m.casting ->> 'idea', m.casting ->> 'occasion', s.first_at
    from (select l.guid, min(l.at) as first_at
            from public.frame_shown_log l
           where l.at >= since
             and l.device <> 'emulator' and l.device not like 'phone-%' and l.device not like 'app:%'
           group by l.guid) s
    join public.frame_holiday_media m on m.guid::text = s.guid
   where coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' or public.is_service('frame-mac')
$$;
