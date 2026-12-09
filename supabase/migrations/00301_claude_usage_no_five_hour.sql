-- A plan with no 5-hour limit (Max 20x / Ultra) reports `five_hour: null` from /api/oauth/usage and leaves
-- the window out of the SDK's rate_limit_event. Such a reading has only the weekly window, so
-- five_hour_pct is null on it, and the repeat filter compares the percentages null-safely.
alter table public.claude_usage alter column five_hour_pct drop not null;

create or replace function public.claude_usage_skip_repeat() returns trigger
language plpgsql as $$
declare
  last public.claude_usage;
begin
  new.five_hour_resets_at := date_trunc('minute', new.five_hour_resets_at + interval '30 seconds');
  new.seven_day_resets_at := date_trunc('minute', new.seven_day_resets_at + interval '30 seconds');
  new.five_hour_pct := round(new.five_hour_pct, 1);
  new.seven_day_pct := round(new.seven_day_pct, 1);
  select * into last from public.claude_usage order by observed_at desc, id desc limit 1;
  if found
     and last.five_hour_pct is not distinct from new.five_hour_pct
     and last.seven_day_pct = new.seven_day_pct
     and last.five_hour_resets_at is not distinct from new.five_hour_resets_at
     and last.seven_day_resets_at is not distinct from new.seven_day_resets_at
     and coalesce(last.status, '') = coalesce(new.status, coalesce(last.status, '')) then
    return null;
  end if;
  return new;
end $$;
