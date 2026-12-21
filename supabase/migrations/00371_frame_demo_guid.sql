-- Non-Local Frame: the demo's curated photo (non-local-frame docs/demo.md § The curated photo): the frame_holiday_media
-- guid of the holiday version the walkthrough shows on every frame, whatever the date. Empty for none, when the
-- walkthrough falls back to the day's own newest version.
alter table public.frame_clock
  add column demo_guid text not null default '';

update public.frame_clock set demo_guid = '5b58d0eb-1832-47aa-b331-646f4fda7c4a' where id;
