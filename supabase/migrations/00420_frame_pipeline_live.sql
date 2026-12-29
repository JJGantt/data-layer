-- The pipeline panels of the mirror station (non-local-frame docs/mirror.md § The pipeline) read again when a photo or
-- a special-day version moves on. The broadcast carries nothing: the page asks its server what changed.
create or replace function public.frame_pipeline_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send('{}'::jsonb, 'change', 'frame-pipeline', false);
  return null;
end;
$$;
revoke execute on function public.frame_pipeline_changed() from public, anon, authenticated;

-- A text's own rows are no step of a photo.
create or replace function public.frame_pipeline_timed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from added where stage not like 'text\_%') then
    perform realtime.send('{}'::jsonb, 'change', 'frame-pipeline', false);
  end if;
  return null;
end;
$$;
revoke execute on function public.frame_pipeline_timed() from public, anon, authenticated;

create trigger frame_pipeline_timed after insert on public.frame_timings
  referencing new table as added for each statement execute function public.frame_pipeline_timed();
create trigger frame_pipeline_media after insert or update of status, error, storage_path on public.frame_media
  for each statement execute function public.frame_pipeline_changed();
create trigger frame_pipeline_requests after insert or delete or update of status, error on public.frame_holiday_requests
  for each statement execute function public.frame_pipeline_changed();
create trigger frame_pipeline_uploads after insert or delete or update of status, error on public.frame_uploads
  for each statement execute function public.frame_pipeline_changed();
