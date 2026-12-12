-- The halo's Photo colour for the background of a picture (non-local-frame watcher/glow.py background_color):
-- Material You's pick over everything but its people, beside `color` (the people's). Which one the halo lights
-- is the frame's Backlight setting (docs/leds.md).
alter table frame_media add column if not exists background_color text;
alter table frame_holiday_media add column if not exists background_color text;
