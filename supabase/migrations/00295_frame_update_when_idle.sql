-- Non-Local Frame updates wait for a frame nobody is using (non-local-frame docs/frame-updates.md). A release is put
-- in at once only when it is urgent (bin/deploy-frames --now: a fix for something that stops the frame being
-- used); otherwise a frame in use holds it and writes the commit it is holding to frame_versions.waiting, and runs it
-- once the frame is idle.
alter table public.frame_releases add column urgent boolean not null default false;
alter table public.frame_versions add column waiting text;
