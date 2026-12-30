-- Whether realtime still holds the caller's subscription to a table. The realtime service can restart, lose a
-- subscription and leave its socket open, answering heartbeats: the frame then hears nothing and is told nothing.
-- The frame app and its updater ask this every minute (non-local-frame frame/cloud.py, frame/updater.py).
create or replace function public.frame_listening(t text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from realtime.subscription s
                  where s.claims ->> 'sub' = auth.uid()::text and s.entity = to_regclass('public.' || quote_ident(t)))
$$;
revoke all on function public.frame_listening(text) from public, anon;
grant execute on function public.frame_listening(text) to authenticated;
