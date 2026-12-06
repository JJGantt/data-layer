-- How long each step of a photo's path takes, from the message arriving to the frames showing it
-- (non-local-frame docs/software.md, Timing). The watcher writes its steps and those of the tagger and the
-- caption layout with the service key; each frame writes when it showed an arriving photo.
create table public.frame_timings (
  id bigint generated always as identity primary key,
  guid text not null,          -- the photo's attachment guid (a message guid for a caption re-layout)
  stage text not null,
  at timestamptz not null default now(),   -- when the stage ended
  ms integer,                  -- how long the stage itself took, where it has a start of its own
  machine text,
  detail jsonb
);
create index frame_timings_guid on public.frame_timings (guid, at);

alter table public.frame_timings enable row level security;
grant insert on public.frame_timings to authenticated;
create policy frame_timings_frames_write on public.frame_timings
  for insert to authenticated with check (public.is_frame());

-- The service key has no auth.uid(); a write made with it (switching the display mode by hand) keeps the
-- frame that last wrote the row as its author instead of failing the not-null check.
create or replace function public.frame_display_stamp() returns trigger
language plpgsql as $$
begin
  new.updated_by := coalesce(auth.uid(), new.updated_by);
  new.updated_at := now();
  return new;
end;
$$;
