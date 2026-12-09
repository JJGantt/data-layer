-- Non-Local Frame: the order the frames play a holiday's versions in (non-local-frame docs/holidays.md § The play
-- order). The order lives here, not in frame code, so the rule can change without a frame update.
--
-- One row per holiday: `guids`, the versions in play order, entry i shown in holiday slot start_slot + i - 1 (a slot
-- is floor(epoch / slot_s), the frames' shared clock); a frame past the end goes round the list again. Every ready
-- version plays once per round (`round_starts`, the index in `guids` where each round begins). Within a round each
-- next version is the one whose tags were seen longest ago, weighted: the same original photo above everything,
-- then the same style, then the same role or named person (frame_holiday_tag_weight). Ties go to a fixed shuffle
-- (md5 of the slot the round starts in and the guid).
--
-- frame_holiday_reorder rebuilds a holiday's row whenever one of its versions is added, removed or changed, and
-- whenever the holiday slot length changes. It keeps what has already played this round and the version on screen
-- now (unless that one is no longer ready), and plans the rest of this round and two more.

create table public.frame_holiday_order (
  holiday      text primary key,
  slot_s       integer not null,
  start_slot   bigint not null,
  guids        text[] not null,
  round_starts integer[] not null,
  updated_at   timestamptz not null default now()
);
alter table public.frame_holiday_order enable row level security;
revoke all on public.frame_holiday_order from anon, authenticated;
grant select on public.frame_holiday_order to authenticated;
create policy frame_holiday_order_frames_read on public.frame_holiday_order
  for select to authenticated using (public.is_frame());
alter publication supabase_realtime add table public.frame_holiday_order;

-- What a version is, for spacing: its original photo, its style (a whole-photo style; characters in their own
-- photo are not a style), the roles in it and the named people in it.
create or replace function public.frame_holiday_tags(source_guid text, casting jsonb) returns text[]
language sql immutable as $$
  select array['photo:' || source_guid]
      || case when coalesce(casting ->> 'treatment', '') not in ('', 'christmas_figures', 'one_character')
              then array['style:' || (casting ->> 'treatment')] else '{}'::text[] end
      || coalesce((select array_agg(distinct 'role:' || (c ->> 'role'))
                     from jsonb_array_elements(coalesce(casting -> 'cast', '[]'::jsonb)) c
                    where coalesce(c ->> 'role', '') not in ('', 'none', 'unchanged')), '{}'::text[])
      || coalesce((select array_agg(distinct 'who:' || (c ->> 'who'))
                     from jsonb_array_elements(coalesce(casting -> 'cast', '[]'::jsonb)) c
                    where (c ->> 'named') = 'true'), '{}'::text[])
$$;

create or replace function public.frame_holiday_tag_weight(tag text) returns double precision
language sql immutable as $$
  select case split_part(tag, ':', 1) when 'photo' then 100.0 when 'style' then 10.0 else 1.0 end
$$;

create or replace function public.frame_holiday_reorder(h text, at timestamptz default clock_timestamp())
returns void
language plpgsql security definer set search_path = public as $$
declare
  slot_len  integer := (select holiday_slot_s from frame_clock where id);
  now_slot  bigint;
  start_at  bigint;
  old       frame_holiday_order%rowtype;
  -- Versions are numbered 1..nv and tags 1..nt; a version's tags are tag_ids[tag_from[v] .. tag_from[v + 1] - 1].
  vg        text[];
  nv        integer;
  tag_from  integer[];
  tag_ids   integer[];
  tw        double precision[];
  nt        integer;
  seen      integer[];             -- tag -> position in the order it was last seen at, 0 for never
  left_n    integer[];             -- tag -> versions still to play this round that carry it
  todo      boolean[];             -- version -> still to play this round
  todo_n    integer;
  seq       integer[] := '{}';     -- the order, as version numbers (0 for a kept guid no longer ready)
  kept      text[] := '{}';
  starts    integer[];
  rounds    integer := 0;
  pos       integer;
  cut       integer;
  rs        integer;
  n         integer;
  v         integer;
  j         integer;
  best      integer;
  best_pen  double precision;
  best_key  text;
  pen       double precision;
  k         text;
begin
  now_slot := floor(extract(epoch from at) / slot_len);
  select array_agg(guid order by guid) into vg
    from frame_holiday_media where holiday = h and status = 'ready';
  if vg is null then
    delete from frame_holiday_order where holiday = h;
    return;
  end if;
  nv := cardinality(vg);
  with vt as (
    select i, t from unnest(vg) with ordinality u(g, i)
      join frame_holiday_media m on m.guid = u.g,
      lateral unnest(frame_holiday_tags(m.source_guid, m.casting)) t
  ), ids as (
    select t, row_number() over (order by t)::integer id from (select distinct t from vt) d
  )
  select (select array_agg(frame_holiday_tag_weight(t) order by id) from ids),
         (select array_agg(id order by i, id) from vt join ids using (t)),
         (select array_agg(coalesce(c, 0) order by i) from generate_series(1, nv) i
            left join (select i, count(*)::integer c from vt group by i) x using (i))
    into tw, tag_ids, tag_from;
  nt := cardinality(tw);
  -- tag_from from per-version counts to start offsets, with one past the end
  j := 1;
  for v in 1 .. nv loop
    n := tag_from[v];
    tag_from[v] := j;
    j := j + n;
  end loop;
  tag_from[nv + 1] := j;
  seen := array_fill(0, array[nt]);

  -- What has already played this round, and the version on screen now, stay as they were. After a change of slot
  -- length the old slots no longer line up with the clock, so the order starts afresh.
  start_at := now_slot;
  starts := array[1];
  select * into old from frame_holiday_order where holiday = h for update;
  if found and old.slot_s = slot_len and cardinality(old.guids) > 0 then
    pos := now_slot - old.start_slot + 1;
    if pos between 1 and cardinality(old.guids) then
      rs := coalesce((select max(s) from unnest(old.round_starts) s where s <= pos), 1);
      cut := greatest(1, least(rs, pos - 20));            -- a few before the round, for spacing at its seam
      if not (old.guids[pos] = any(vg)) then
        pos := pos - 1;                                    -- the one on screen is gone: replace it now
      end if;
      if pos >= cut then
        kept := old.guids[cut:pos];
        start_at := old.start_slot + cut - 1;
        starts := array[greatest(1, rs - cut + 1)];
      end if;
    end if;
  end if;
  for n in 1 .. cardinality(kept) loop
    v := coalesce(array_position(vg, kept[n]), 0);
    seq := seq || v;
    if v > 0 then
      for j in tag_from[v] .. tag_from[v + 1] - 1 loop
        seen[tag_ids[j]] := n;
      end loop;
    end if;
  end loop;

  todo := array_fill(true, array[nv]);
  for n in starts[1] .. cardinality(seq) loop
    if seq[n] > 0 then todo[seq[n]] := false; end if;
  end loop;
  loop
    todo_n := 0;
    left_n := array_fill(0, array[nt]);
    for v in 1 .. nv loop
      if todo[v] then
        todo_n := todo_n + 1;
        for j in tag_from[v] .. tag_from[v + 1] - 1 loop
          left_n[tag_ids[j]] := left_n[tag_ids[j]] + 1;
        end loop;
      end if;
    end loop;
    if todo_n = 0 then
      rounds := rounds + 1;
      exit when rounds >= 3;
      todo := array_fill(true, array[nv]);
      starts := starts || (cardinality(seq) + 1);
      continue;
    end if;
    -- Play out the round.
    while todo_n > 0 loop
      n := cardinality(seq) + 1;
      best := 0;
      for v in 1 .. nv loop
        continue when not todo[v];
        pen := 0;
        for j in tag_from[v] .. tag_from[v + 1] - 1 loop
          if seen[tag_ids[j]] > 0 then
            pen := pen + tw[tag_ids[j]] / (n - seen[tag_ids[j]]);
          end if;
          -- A tag many versions still waiting share goes earlier, so the round does not end on a run of them.
          pen := pen - 0.5 * tw[tag_ids[j]] * (left_n[tag_ids[j]] - 1) / todo_n;
        end loop;
        if best = 0 or pen <= best_pen then
          k := md5((start_at + starts[cardinality(starts)] - 1) || ':' || vg[v]);
          if best = 0 or pen < best_pen or k < best_key then
            best := v; best_pen := pen; best_key := k;
          end if;
        end if;
      end loop;
      seq := seq || best;
      todo[best] := false;
      todo_n := todo_n - 1;
      for j in tag_from[best] .. tag_from[best + 1] - 1 loop
        seen[tag_ids[j]] := n;
        left_n[tag_ids[j]] := left_n[tag_ids[j]] - 1;
      end loop;
    end loop;
  end loop;

  insert into frame_holiday_order (holiday, slot_s, start_slot, guids, round_starts, updated_at)
  values (h, slot_len, start_at,
          kept || array(select vg[seq[i]] from generate_series(cardinality(kept) + 1, cardinality(seq)) i order by i),
          starts, now())
  on conflict (holiday) do update
    set slot_s = excluded.slot_s, start_slot = excluded.start_slot, guids = excluded.guids,
        round_starts = excluded.round_starts, updated_at = excluded.updated_at;
end $$;
revoke all on function public.frame_holiday_reorder(text, timestamptz) from public, anon, authenticated;

-- Rebuilt whenever a version is added, removed or changed in a way the order reads, and on a new slot length.
create or replace function public.frame_holiday_order_on_media() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  h text;
begin
  for h in
    select x from new_rows n join old_rows o using (guid),
           lateral (values (n.holiday), (o.holiday)) v(x)
     where 'ready' in (n.status, o.status)
       and (n.status, n.holiday, n.source_guid, n.casting) is distinct from (o.status, o.holiday, o.source_guid, o.casting)
     group by x
  loop
    perform frame_holiday_reorder(h);
  end loop;
  return null;
end $$;

create or replace function public.frame_holiday_order_on_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare h text;
begin
  for h in select distinct holiday from new_rows where status = 'ready' loop
    perform frame_holiday_reorder(h);
  end loop;
  return null;
end $$;

create or replace function public.frame_holiday_order_on_delete() returns trigger
language plpgsql security definer set search_path = public as $$
declare h text;
begin
  for h in select distinct holiday from old_rows where status = 'ready' loop
    perform frame_holiday_reorder(h);
  end loop;
  return null;
end $$;

create trigger frame_holiday_order_insert after insert on public.frame_holiday_media
  referencing new table as new_rows for each statement execute function public.frame_holiday_order_on_insert();
create trigger frame_holiday_order_update after update on public.frame_holiday_media
  referencing new table as new_rows old table as old_rows
  for each statement execute function public.frame_holiday_order_on_media();
create trigger frame_holiday_order_delete after delete on public.frame_holiday_media
  referencing old table as old_rows for each statement execute function public.frame_holiday_order_on_delete();

create or replace function public.frame_holiday_order_on_clock() returns trigger
language plpgsql security definer set search_path = public as $$
declare h text;
begin
  if new.holiday_slot_s is distinct from old.holiday_slot_s then
    for h in select holiday from frame_holiday_order loop
      perform frame_holiday_reorder(h);
    end loop;
  end if;
  return null;
end $$;
create trigger frame_holiday_order_clock after update on public.frame_clock
  for each row execute function public.frame_holiday_order_on_clock();

select public.frame_holiday_reorder(holiday)
  from (select distinct holiday from public.frame_holiday_media where status = 'ready') h;
