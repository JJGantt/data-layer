-- Non-Local Frame: the present button's spinning ring is gone (non-local-frame docs/holidays.md), and
-- frame_holiday_working (00336) was read only by it. Its trigger on frame_holiday_requests goes with it.

alter publication supabase_realtime drop table public.frame_holiday_working;
drop trigger if exists frame_holiday_working_sync on public.frame_holiday_requests;
drop function if exists public.frame_holiday_working_sync();
drop function if exists public.frame_holiday_working_set(text, text);
drop table if exists public.frame_holiday_working;
