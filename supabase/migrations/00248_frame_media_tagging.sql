-- Family frame: a portrait copy of each photo beside the landscape one, the baby-mode crops, and the
-- automatic tagging's record (family-frame faces/tag.py, started by the watcher for every new photo).
alter table public.frame_media
  add column portrait_path text,      -- the copy fitted to 800x1280; storage_path is fitted to 1280x800
  add column crops jsonb,             -- {"Aiden": {"landscape": path, "portrait": path}}: baby-mode halves
  add column tagged_at timestamptz,   -- when tag.py last finished this photo
  add column tag_review jsonb;        -- what tag.py found and decided, face by face, for checking by eye
