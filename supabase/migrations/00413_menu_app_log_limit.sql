-- The restaurant menu app's usage log (app_logs) takes a bounded amount from the app's own key: a row of
-- up to 100,000 characters, and up to 2,000 rows and 5 MB in an hour (its busiest hour to date was 481
-- rows, its longest row 25,595 characters). Rows past that are dropped, not refused, so the app never sees
-- an error, and the first drop of each hour is reported to the ops responder as supabase/menu-app-log.
-- Rows the hub writes with the service key are not limited.

-- What the app's key has written, by the hour. The log's own timestamps come from the device, so they
-- cannot be counted by.
create table public.app_log_intake (
  hour     timestamptz primary key,
  rows     integer not null default 0,
  chars    bigint  not null default 0,
  dropped  integer not null default 0
);
revoke all on public.app_log_intake from anon, authenticated;

create or replace function public.app_logs_limit() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  size integer := length(row_to_json(new)::text);
  h    timestamptz := date_trunc('hour', now());
  took app_log_intake;
begin
  insert into app_log_intake (hour) values (h) on conflict do nothing;
  if found then delete from app_log_intake where hour < h - interval '7 days'; end if;

  update app_log_intake set rows = rows + 1, chars = chars + size
   where hour = h and size <= 100000 and rows < 2000 and chars + size <= 5000000;
  if found then return new; end if;

  update app_log_intake set dropped = dropped + 1 where hour = h returning * into took;
  if took.dropped = 1 then
    perform net.http_post(
      url := 'https://ops-responder.fly.dev/error',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || coalesce((select decrypted_secret from vault.decrypted_secrets where name = 'ops_token'), '')),
      body := jsonb_build_array(jsonb_build_object(
        'machine', 'supabase', 'service', 'menu-app-log',
        'message', 'app_logs: dropping rows from the menu app''s key, over its limit',
        'at', now(),
        'context', jsonb_build_object('row_chars', size, 'hour_rows', took.rows, 'hour_chars', took.chars,
                                      'look', 'data-layer migration 00413; app_log_intake'))));
  end if;
  return null;
end $$;
revoke all on function public.app_logs_limit() from public, anon, authenticated;

create trigger app_logs_limit before insert on public.app_logs
  for each row when (current_user = 'anon') execute function public.app_logs_limit();
