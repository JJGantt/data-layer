-- Family frame: each child's age on the day of the photo, for baby mode's label and its age sync:
-- {"Aiden": {"days": 553, "months": 18}} (family-frame faces/tag.py, tagrules.age_on).
alter table public.frame_media add column if not exists ages jsonb;
