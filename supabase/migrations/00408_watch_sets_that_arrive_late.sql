-- A watch set is logged by when it HAPPENED, not by when its report arrives.
--
-- The watch keeps a report until the server has it, so one made in a gym with no connection can land an
-- hour later. workset_report_to_set() asked what the watcher is armed to now: by then the arming had
-- lapsed and the set was never logged, or another exercise was armed and it was logged as that. So every
-- arming is remembered with the time it covers, and a report takes the one that covered its own moment.

create table if not exists set_watcher_armings (
    id          bigint generated always as identity primary key,
    exercise    text not null,
    exercise_id int references exercise_catalog(id) on update cascade on delete set null,
    weight_lbs  real,
    armed_at    timestamptz not null,
    -- the newest set logged under it; ten minutes with none lapses it, as set_watcher_is_armed() has it
    last_set_at timestamptz,
    -- when it was replaced or cleared; null for the one set_watcher holds
    ended_at    timestamptz
);
create index if not exists set_watcher_armings_armed_at on set_watcher_armings (armed_at desc);
alter table set_watcher_armings enable row level security;
revoke all on set_watcher_armings from anon, authenticated;

insert into set_watcher_armings (exercise, exercise_id, weight_lbs, armed_at, last_set_at)
select exercise, exercise_id, weight_lbs, armed_at, last_set_at from set_watcher
 where id = 1 and exercise is not null and armed_at is not null
   and not exists (select 1 from set_watcher_armings);

-- set_watcher stays the one row that is written; this keeps its history.
create or replace function set_watcher_remember() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
    if new.exercise is not distinct from old.exercise and new.exercise_id is not distinct from old.exercise_id
       and new.weight_lbs is not distinct from old.weight_lbs and new.armed_at is not distinct from old.armed_at then
        update set_watcher_armings set last_set_at = new.last_set_at where ended_at is null;
        return null;
    end if;
    update set_watcher_armings
       set ended_at = case when new.armed_at is distinct from old.armed_at then coalesce(new.armed_at, now()) else now() end
     where ended_at is null;
    if new.exercise is not null then
        insert into set_watcher_armings (exercise, exercise_id, weight_lbs, armed_at, last_set_at)
        values (new.exercise, new.exercise_id, new.weight_lbs,
                case when new.armed_at is distinct from old.armed_at then coalesce(new.armed_at, now()) else now() end,
                new.last_set_at);
    end if;
    return null;
end $$;
revoke execute on function set_watcher_remember() from public, anon, authenticated;

drop trigger if exists set_watcher_remember_trg on set_watcher;
create trigger set_watcher_remember_trg after update on set_watcher
    for each row execute function set_watcher_remember();

create or replace function workset_report_to_set() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
    a set_watcher_armings%rowtype;
    new_id bigint;
begin
    -- Removed on the wrist before it was ever sent.
    if new.deleted then return new; end if;
    select * into a from set_watcher_armings
     where armed_at <= new.occurred_at
       and (ended_at is null or ended_at > new.occurred_at)
       and greatest(armed_at, last_set_at) > new.occurred_at - interval '10 minutes'
     order by armed_at desc limit 1;
    if not found then return new; end if;
    insert into sets (occurred_at, exercise, exercise_id, weight_lbs, reps)
    values (
        -- local wall clock, matching helpers.toEastern()
        to_char(new.occurred_at at time zone 'America/New_York', 'YYYY-MM-DD"T"HH24:MI:SS'),
        a.exercise, a.exercise_id, a.weight_lbs, coalesce(new.corrected_reps, new.reps))
    returning id into new_id;
    update workset_reports set set_id = new_id where id = new.id;
    -- A set that arrives after a later one must not move the clock back.
    if a.ended_at is null then
        update set_watcher set last_set_at = greatest(last_set_at, new.occurred_at) where id = 1;
    else
        update set_watcher_armings set last_set_at = greatest(last_set_at, new.occurred_at) where id = a.id;
    end if;
    return new;
end $$;

-- The watch sends a report again when its answer was lost. The `workset` function answers with the row
-- already stored, and this holds when two copies arrive at once.
create unique index if not exists workset_reports_once on workset_reports (occurred_at, reps);
