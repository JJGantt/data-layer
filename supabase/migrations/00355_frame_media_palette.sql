-- A picture's main colours, '#rrggbb' each (non-local-frame watcher/glow.py palette): what the halo's Always on Photo
-- source moves through, beside `color` and `background_color` (frame/halo.py drift).
alter table frame_media add column if not exists palette text[];
alter table frame_holiday_media add column if not exists palette text[];
