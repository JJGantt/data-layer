-- A watch set is logged whatever order the reports arrive in.
--
-- An arming lapses ten minutes after its newest set, and the watch sends everything it kept offline at once, in no
-- order. Taken as they arrive, a late set looks lapsed until the earlier one that kept the arming alive is in, so a
-- report that covers its arming's time but is out of reach WAITS, and each set logged lets the next one in.

alter table workset_reports add column if not exists waiting boolean not null default false;

create or replace function workset_report_to_set() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
    a set_watcher_armings%rowtype;
    r workset_reports%rowtype;
    new_id bigint;
begin
    -- Removed on the wrist before it was ever sent.
    if new.deleted then return new; end if;
    -- One report at a time: two at once would each miss the set the other logs. It is this row that is locked because
    -- arming takes it before set_watcher_armings, and the other way round they could wait for each other.
    perform 1 from set_watcher where id = 1 for update;
    select * into a from set_watcher_armings
     where armed_at <= new.occurred_at and (ended_at is null or ended_at > new.occurred_at)
     order by armed_at desc limit 1;
    if not found then return new; end if;
    update workset_reports set waiting = true where id = new.id;
    loop
        select * into r from workset_reports
         where waiting and not deleted and set_id is null
           and occurred_at >= a.armed_at and (a.ended_at is null or occurred_at < a.ended_at)
           and occurred_at < greatest(a.armed_at, a.last_set_at) + interval '10 minutes'
         order by occurred_at limit 1;
        exit when not found;
        insert into sets (occurred_at, exercise, exercise_id, weight_lbs, reps)
        values (
            -- local wall clock, matching helpers.toEastern()
            to_char(r.occurred_at at time zone 'America/New_York', 'YYYY-MM-DD"T"HH24:MI:SS'),
            a.exercise, a.exercise_id, a.weight_lbs, coalesce(r.corrected_reps, r.reps))
        returning id into new_id;
        update workset_reports set set_id = new_id, waiting = false where id = r.id;
        -- A set that arrives after a later one must not move the clock back.
        a.last_set_at := greatest(a.last_set_at, r.occurred_at);
        if a.ended_at is null then
            update set_watcher set last_set_at = a.last_set_at where id = 1;
        else
            update set_watcher_armings set last_set_at = a.last_set_at where id = a.id;
        end if;
    end loop;
    return new;
end $$;
