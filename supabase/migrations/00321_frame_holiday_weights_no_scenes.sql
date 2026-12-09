-- Christmas makes no scenes (the people moved into a new place): their weights go, and styles take the larger share
-- of what is left (60 / 40 against characters).
delete from public.frame_holiday_weights
 where holiday = 'Christmas' and (grp = 'scenes' or (grp = 'treatment' and key = 'scenes'));
update public.frame_holiday_weights set weight = 10.0, updated_at = now()
 where holiday = 'Christmas' and grp = 'treatment' and key = 'styles';
update public.frame_holiday_weights set weight = 6.7, updated_at = now()
 where holiday = 'Christmas' and grp = 'treatment' and key = 'characters';
