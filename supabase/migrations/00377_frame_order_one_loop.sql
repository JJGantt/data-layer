-- Non-Local Frame: frame_holiday_reorder (00376) looks at the entries before a place once per place, and keeps its count
-- of close versions still to play in the same loop that scores them. The order it makes is the same.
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
  cnt       integer[];             -- tag -> how many versions carry it
  ideal     double precision[];    -- tag -> the gap it should have, in entries: versions / cnt
  last      double precision[];    -- tag -> position last seen at this round, or its starting phase
  d         double precision;
  tg        integer;               -- a tag
  wt        double precision;      -- its weight
  half      constant double precision := 0.5;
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
  -- The original photos' places in the order they were sent (non-local-frame docs/holidays.md § The play order): a
  -- version is kept off the entries just before it whose originals were sent close to its own, as near in that order
  -- as a quarter of the originals or within six hours (Jared, 2026-12-22).
  src_rank  integer[];             -- version -> its original's rank in sent order
  src_at    double precision[];    -- version -> its original's sent time, epoch seconds
  near_w    double precision;
  dr        double precision;
  r1        integer;               -- the entry before: its original's rank and sent time, null for none
  a1        double precision;
  r2        integer;               -- the one before that
  a2        double precision;
  look1     text;                  -- the entry before's treatment, null for none
  placed    boolean;               -- the entry before was placed by this round's loop
  near_all  integer[];             -- version -> versions sent close to it
  near_left integer[];             -- the same, of those still to play this round
  u         integer;
  v_look    text[];                -- version -> its treatment, '' for none
begin
  now_slot := floor(extract(epoch from at) / slot_len);
  select array_agg(guid order by guid) into vg
    from frame_holiday_media where holiday = h and status = 'ready';
  if vg is null then
    delete from frame_holiday_order where holiday = h;
    return;
  end if;
  nv := cardinality(vg);
  select array_agg(r order by i), array_agg(t order by i), greatest(2, count(distinct r) / 4.0), array_agg(look order by i)
    into src_rank, src_at, near_w, v_look
    from (select u.i, dense_rank() over (order by f.sent_at nulls first, m.source_guid collate "C")::integer r,
                 coalesce(extract(epoch from f.sent_at), 0)::double precision t,
                 coalesce(m.casting ->> 'treatment', '') look
            from unnest(vg) with ordinality u(g, i)
            join frame_holiday_media m on m.guid = u.g
            left join frame_media f on f.attachment_guid = m.source_guid) z;
  with r as (select * from unnest(src_rank, src_at) with ordinality x(rk, t, i))
  select array_agg(c order by i) into near_all
    from (select p.i, count(q.i)::integer c
            from r p left join r q on q.i <> p.i and (abs(q.rk - p.rk) < near_w or abs(q.t - p.t) < 6 * 3600)
           group by p.i) z;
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
  cnt := array_fill(0, array[nt]);
  foreach j in array tag_ids loop
    cnt[j] := cnt[j] + 1;
  end loop;
  ideal := array_fill(0::double precision, array[nt]);
  for j in 1 .. nt loop
    ideal[j] := nv::double precision / cnt[j];
  end loop;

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
    for v in 1 .. nv loop
      if todo[v] then todo_n := todo_n + 1; end if;
    end loop;
    if todo_n = 0 then
      rounds := rounds + 1;
      exit when rounds >= want;
      todo := array_fill(true, array[nv]);
      starts := starts || (cardinality(seq) + 1);
      continue;
    end if;
    -- Each tag is due once every ideal[t] entries; one not yet seen starts at a phase of its own (fixed by a hash),
    -- so the tags of a round spread through it rather than all falling due at its start.
    left_n := array_fill(0, array[nt]);
    for v in 1 .. nv loop
      if todo[v] then
        for j in tag_from[v] .. tag_from[v + 1] - 1 loop
          left_n[tag_ids[j]] := left_n[tag_ids[j]] + 1;
        end loop;
      end if;
    end loop;
    last := array_fill(0::double precision, array[nt]);
    for j in 1 .. nt loop
      if seen[j] > 0 then
        last[j] := seen[j];
      elsif cnt[j] = 1 or tw[j] >= 100 then
        -- Never too soon: a tag on one version alone, and the original photo, which is only ever kept apart from its
        -- other versions (a starting phase could hold a photo back until its versions had to end the round together).
        last[j] := -1e9;
      else
        last[j] := (cardinality(seq) + 1) - ideal[j] * (('x' || substr(md5(j || ':' || start_at), 1, 8))::bit(32)::bigint
                   / 4294967296.0);
      end if;
    end loop;
    near_left := near_all;
    for v in 1 .. nv loop
      continue when todo[v];                               -- played already in the round under way
      for u in 1 .. nv loop
        if abs(src_rank[u] - src_rank[v]) < near_w or abs(src_at[u] - src_at[v]) < 6 * 3600 then
          near_left[u] := near_left[u] - 1;
        end if;
      end loop;
    end loop;
    placed := false;
    while todo_n > 0 loop
      n := cardinality(seq) + 1;
      best := 0;
      r1 := null; a1 := null; look1 := null; r2 := null; a2 := null;
      if n > 1 and seq[n - 1] > 0 then
        r1 := src_rank[seq[n - 1]]; a1 := src_at[seq[n - 1]]; look1 := nullif(v_look[seq[n - 1]], '');
      end if;
      if n > 2 and seq[n - 2] > 0 then
        r2 := src_rank[seq[n - 2]]; a2 := src_at[seq[n - 2]];
      end if;
      for v in 1 .. nv loop
        continue when not todo[v];
        pen := 0;
        for j in tag_from[v] .. tag_from[v + 1] - 1 loop
          tg := tag_ids[j];
          wt := tw[tg];
          d := (n - last[tg]) / ideal[tg];
          if d < 1 then
            pen := pen + wt * (1 - d);                     -- too soon
          elsif cnt[tg] > 1 then
            pen := pen - wt * (d - 1);                     -- overdue
          end if;
          -- A tag many versions still waiting share goes earlier, so the round does not end on a run of them.
          pen := pen - half * wt * (left_n[tg] - 1) / todo_n;
        end loop;
        -- Sent close to the entry before it (1000) or the one before that (300). One placed just now is also one
        -- fewer still to play close to this one.
        if r1 is not null then
          dr := abs(src_rank[v] - r1);
          if dr < near_w or abs(src_at[v] - a1) < 21600 then
            pen := pen + 1000 * (1 - least(dr, near_w) / near_w / 2);
            if placed then near_left[v] := near_left[v] - 1; end if;
          end if;
        end if;
        if r2 is not null then
          dr := abs(src_rank[v] - r2);
          if dr < near_w or abs(src_at[v] - a2) < 21600 then
            pen := pen + 300 * (1 - least(dr, near_w) / near_w / 2);
          end if;
        end if;
        -- The same treatment as the entry before it.
        if v_look[v] = look1 then
          pen := pen + 500;
        end if;
        -- One with many still to play sent close to it goes earlier, so the round does not end on a run of them.
        pen := pen - 400::double precision * near_left[v] / todo_n;
        if best = 0 or pen <= best_pen then
          k := md5((start_at + starts[cardinality(starts)] - 1) || ':' || vg[v]);
          if best = 0 or pen < best_pen or k < best_key then
            best := v; best_pen := pen; best_key := k;
          end if;
        end if;
      end loop;
      seq := seq || best;
      todo[best] := false;
      placed := true;
      todo_n := todo_n - 1;
      for j in tag_from[best] .. tag_from[best + 1] - 1 loop
        seen[tag_ids[j]] := n;
        last[tag_ids[j]] := n;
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
