-- Non-Local Frame: what a directed holiday version made of each person (non-local-frame faces/christmas_ledger.py):
-- {treatment, cast: [{who, named, age, main, role, detail}], direction}. The director's view of what everyone has
-- been is computed from the versions that exist, so a removed version stops counting with no other bookkeeping.
alter table public.frame_holiday_media add column casting jsonb;
