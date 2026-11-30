-- A REMINDER THAT FIRES ON A PLACE instead of a time: "when I leave the old house, remind me to get eggs".
--
-- It is an ordinary list item with no `due` and a place on it. When a location point (location_points,
-- status-hub docs/LOCATION.md) shows the condition met, this trigger sets the item's `due` to that
-- moment, and from there it is a dated item like any other: the hub's due scheduler (status-hub
-- lib/jobs.js) sees the list_items change within a second and pushes it. Nothing new has to deliver it,
-- and nothing polls: the evaluation runs inside the insert of each point.
--
--   place_event   'arrive' fires on the first point inside the circle;
--                 'leave' fires on the first point clearly outside it after one inside (place_armed_at),
--                 or at once on the phone's iOS `depart` visit row at the place.
--   place_lat/lon the centre; place_radius_m the circle (150 m unless given); place_label how he named it.
--   place_armed_at when a 'leave' item first saw him inside. A point counts as inside only when its own
--                 accuracy is no wider than the circle, and as outside only when even its error bar is clear
--                 of it, so a coarse cell fix can neither arm nor fire one.
--   place_fired_at when the trigger fired it (its `due` is the same moment, in local wall clock).

alter table list_items add column if not exists place_event    text check (place_event in ('arrive', 'leave'));
alter table list_items add column if not exists place_lat      double precision;
alter table list_items add column if not exists place_lon      double precision;
alter table list_items add column if not exists place_radius_m real;
alter table list_items add column if not exists place_label    text;
alter table list_items add column if not exists place_armed_at timestamptz;
alter table list_items add column if not exists place_fired_at timestamptz;

alter table list_items drop constraint if exists list_items_place_complete;
alter table list_items add constraint list_items_place_complete
  check (place_event is null or (place_lat is not null and place_lon is not null));

create index if not exists list_items_place_pending on list_items (id)
  where place_event is not null and place_fired_at is null and deleted = false and completed_at is null;

create or replace function place_reminders_on_point() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  r       record;
  d       double precision;
  rad     double precision;
  acc     double precision := coalesce(new.h_acc, 5000);
  inside  boolean;
  outside boolean;
  stamp   text;
begin
  for r in
    select id, place_event, place_lat, place_lon, coalesce(place_radius_m, 150) as radius, place_armed_at
      from list_items
     where place_event is not null and place_fired_at is null and deleted = false and completed_at is null
  loop
    rad := r.radius;
    -- haversine, metres
    d := 2 * 6371000 * asin(sqrt(
           power(sin(radians(new.lat - r.place_lat) / 2), 2)
         + cos(radians(r.place_lat)) * cos(radians(new.lat)) * power(sin(radians(new.lon - r.place_lon) / 2), 2)));
    inside  := d <= rad and acc <= rad;
    outside := d - acc > rad;

    if (r.place_event = 'arrive' and inside)
       or (r.place_event = 'leave' and inside and new.source = 'depart')
       or (r.place_event = 'leave' and outside and r.place_armed_at is not null and new.at > r.place_armed_at) then
      stamp := to_char(now() at time zone 'America/New_York', 'YYYY-MM-DD"T"HH24:MI:SS');
      update list_items set due = stamp, scheduled_at = stamp, place_fired_at = now(),
                            updated = to_char(now() at time zone 'America/New_York', 'YYYY-MM-DD"T"HH24:MI:SS')
       where id = r.id;
    elsif r.place_event = 'leave' and inside and r.place_armed_at is null then
      update list_items set place_armed_at = new.at where id = r.id;
    end if;
  end loop;
  return null;
end $$;

drop trigger if exists place_reminders on location_points;
create trigger place_reminders after insert or update on location_points
  for each row execute function place_reminders_on_point();
