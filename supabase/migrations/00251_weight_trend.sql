-- The weigh-ins the weight trend counts: one per day, the first of the day, and a scale reading only
-- when it was taken before 2pm. Every reading is still kept in weight_log; this is what the trend, the
-- maintenance estimate and the macro split read. Manual entries are exempt from the 2pm cut because their
-- logged_at is when he said the number, not when he stepped on the scale.
create or replace view weight_trend with (security_invoker = on) as
select distinct on (date) id, date, weight_lbs, logged_at, source
from weight_log
where source <> 'withings' or substr(logged_at, 12, 5) < '14:00'
order by date, logged_at, id;
