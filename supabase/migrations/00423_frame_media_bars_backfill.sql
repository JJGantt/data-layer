-- The bars (00422) of every photo and holiday version stored before the watcher made them, whose four pictures
-- non-local-frame watcher/blurbars.py has uploaded: written in one statement, so the frames read their lists again once.
create or replace function pg_temp.frame_bars(p text) returns jsonb language sql stable as $$
  select case when count(*) = 4 then jsonb_object_agg(s.screen, o.name) end
    from unnest(array['frame-landscape', 'frame-portrait', 'phone-landscape', 'phone-portrait']) s(screen)
    join storage.objects o on o.bucket_id = 'non-local-frame'
     and o.name = regexp_replace(p, '\.[^.]*$', '') || '-bars-' || s.screen || '.jpg'
$$;
update public.frame_media m set bars = pg_temp.frame_bars(m.storage_path)
 where m.status = 'ready' and m.bars is null and pg_temp.frame_bars(m.storage_path) is not null;
update public.frame_holiday_media m set bars = pg_temp.frame_bars(m.storage_path)
 where m.status = 'ready' and m.bars is null and pg_temp.frame_bars(m.storage_path) is not null;
