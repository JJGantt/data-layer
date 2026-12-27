-- A scale reading after midnight and before 4am is still the evening's weight, pounds above the morning's, and as the
-- first reading of its date it took the morning weigh-in's place. The trend counts a scale reading from 4am to 2pm.
-- Every reading is still kept in weight_log. Manual entries stay exempt: their logged_at is when he said the number.
create or replace view weight_trend with (security_invoker = on) as
select distinct on (date) id, date, weight_lbs, logged_at, source
from weight_log
where source <> 'withings' or (substr(logged_at, 12, 5) >= '04:00' and substr(logged_at, 12, 5) < '14:00')
order by date, logged_at, id;
