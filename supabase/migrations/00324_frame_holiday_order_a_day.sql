-- Non-Local Frame: a holiday's play order (00323) plans enough rounds to cover a day of slots, at least three and
-- within 3000 entries, so short slots do not run off the end of the list and repeat it within the day.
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
  want      integer;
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
  -- Enough rounds to cover a day of slots (at least three), within 3000 entries.
  want := greatest(3, least(ceil(86400.0 / slot_len / nv), ceil(3000.0 / nv)))::integer;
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
      exit when rounds >= want;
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

select public.frame_holiday_reorder(holiday) from public.frame_holiday_order;
