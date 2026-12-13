-- Non-Local Frame: which holiday versions a frame has shown since a moment, each once with when it was first shown
-- (non-local-frame docs/holidays.md § Finding a date's styles: the 30-day ledger counts only styles shown on a
-- screen, and an arrival takes a style of its date not yet shown). From frame_shown_log (kept 30 days), frames only:
-- the emulator, the companion-app pages (phone-*, app:*) are not a frame on a wall. Service key only.
create or replace function public.frame_shown_versions(since timestamptz)
returns table (guid text, holiday text, idea text, occasion text, first_at timestamptz)
language sql stable security definer set search_path = public as $$
  select m.guid::text, m.holiday, m.casting ->> 'idea', m.casting ->> 'occasion', min(l.at)
    from public.frame_shown_log l
    join public.frame_holiday_media m on m.guid::text = l.guid
   where l.at >= since
     and l.device <> 'emulator' and l.device not like 'phone-%' and l.device not like 'app:%'
   group by 1, 2, 3, 4
$$;
revoke all on function public.frame_shown_versions(timestamptz) from public, anon, authenticated;
grant execute on function public.frame_shown_versions(timestamptz) to service_role;
