-- Non-Local Frame: a date's things in the admin gallery (non-local-frame docs/holidays.md § The daily pipeline).
-- A date's menu (holiday "MM-DD", kind "date") lists its things, each with the strength its research gave it; their
-- target weights are frame_holiday_weights rows in group "things", which the date director reads.
alter table public.frame_holiday_menus add column things jsonb;   -- [{key, name, strength, year, what}], dates only
