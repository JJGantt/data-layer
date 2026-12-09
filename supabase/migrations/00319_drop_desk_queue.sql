-- desk_queue held work a machine had no room for. Nothing writes it (work a machine cannot take goes to
-- another machine at once), and a row in it would launch a session on the Pi with no signature to check.
drop table if exists public.desk_queue;
