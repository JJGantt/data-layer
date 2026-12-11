-- A holiday version's colour for the frame's halo, as frame_media.color is a photo's: its most prominent colour at
-- full brightness (non-local-frame watcher/glow.py light_color), written by faces/holiday_requests.py publish.
-- The backlight's Always on Photo source lights in it while the version is on screen.
alter table frame_holiday_media add column if not exists color text;
