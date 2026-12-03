-- Family frame: who is in each photo and where, for baby mode's crop. A map from a person's name to
-- their face box as fractions of the upright photo: {"Aiden": [x0, y0, x1, y1]}. Written by
-- family-frame faces/publish_people.py from the faces named on the Mac; frames read it.
alter table public.frame_media add column people jsonb;
create index frame_media_people on public.frame_media using gin (people);
