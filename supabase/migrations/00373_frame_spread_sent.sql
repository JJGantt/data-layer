-- Non-Local Frame: two photos sent close together never play one after the other (Jared, 2026-12-22;
-- non-local-frame docs/software.md § The back end chooses the photo). The library's pick (frame_library_pick, the
-- rules of frame/slideshow.py library_pick) ranks the photos in the order they were sent and follows each with the
-- one about 38% of the library further on; a holiday's play order (frame_holiday_reorder) keeps a version off the
-- two entries before it whose originals were sent near its own.

-- library_pick's walk for round rnd over n photos: (c, s), the rank it ends on and its forward step.
create or replace function public.frame_round_walk(n bigint, rnd bigint, out c bigint, out s bigint)
language plpgsql immutable as $$
declare
  jitter bigint := greatest(1, n / 25);
  base   bigint := floor(n * 0.381966 + 0.5);
begin
  c := mod(mod(rnd * (n / 2 - base), n) + n, n);
  s := greatest(1, base + mod(public.frame_fnv1a('s:' || rnd), jitter) - jitter / 2);
  while gcd(s, n) <> 1 loop
    s := s + 1;
  end loop;
  s := mod(s, n);
  if s = 0 then s := 1; end if;
end $$;

-- slideshow.library_pick: the photos in sent order (frame_media.sent_at, ties and photos without one by guid); round
-- rnd = slot / n steps from c + s by s, or by -s when that starts further from where the round before ended.
create or replace function public.frame_library_pick(guids text[], slot bigint) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  gs   text[];
  n    bigint;
  rnd  bigint;
  pos  bigint;
  w    record;
  prev bigint;
  st   bigint;
begin
  select array_agg(u.x order by m.sent_at nulls first, u.x collate "C") into gs
    from (select distinct x from unnest(guids) x where coalesce(x, '') <> '') u
    left join lateral (select min(f.sent_at) sent_at from frame_media f where f.attachment_guid = u.x) m on true;
  n := coalesce(cardinality(gs), 0);
  if n = 0 then
    return null;
  end if;
  rnd := floor(slot::numeric / n);
  pos := slot - rnd * n;
  select * into w from frame_round_walk(n, rnd);
  prev := (frame_round_walk(n, rnd - 1)).c;
  st := w.s;
  if least(mod(mod(w.c - st - prev, n) + n, n), mod(mod(prev - w.c + st, n) + n, n))
     > least(mod(mod(w.c + st - prev, n) + n, n), mod(mod(prev - w.c - st, n) + n, n)) then
    st := -st;
  end if;
  return gs[1 + mod(mod(w.c + (pos + 1) * st, n) + n, n)];
end $$;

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
  p         integer;
  dr        double precision;
begin
  now_slot := floor(extract(epoch from at) / slot_len);
  select array_agg(guid order by guid) into vg
    from frame_holiday_media where holiday = h and status = 'ready';
  if vg is null then
    delete from frame_holiday_order where holiday = h;
    return;
  end if;
  nv := cardinality(vg);
  select array_agg(r order by i), array_agg(t order by i), greatest(2, count(distinct r) / 4.0)
    into src_rank, src_at, near_w
    from (select u.i, dense_rank() over (order by f.sent_at nulls first, m.source_guid collate "C")::integer r,
                 coalesce(extract(epoch from f.sent_at), 0)::double precision t
            from unnest(vg) with ordinality u(g, i)
            join frame_holiday_media m on m.guid = u.g
            left join frame_media f on f.attachment_guid = m.source_guid) z;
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
    while todo_n > 0 loop
      n := cardinality(seq) + 1;
      best := 0;
      for v in 1 .. nv loop
        continue when not todo[v];
        pen := 0;
        for j in tag_from[v] .. tag_from[v + 1] - 1 loop
          d := (n - last[tag_ids[j]]) / ideal[tag_ids[j]];
          if d < 1 then
            pen := pen + tw[tag_ids[j]] * (1 - d);             -- too soon
          elsif cnt[tag_ids[j]] > 1 then
            pen := pen - tw[tag_ids[j]] * (d - 1);             -- overdue
          end if;
          -- A tag many versions still waiting share goes earlier, so the round does not end on a run of them.
          pen := pen - 0.5 * tw[tag_ids[j]] * (left_n[tag_ids[j]] - 1) / todo_n;
        end loop;
        -- Sent close to the entry before it (1000) or the one before that (300).
        for p in 1 .. 2 loop
          continue when n - p < 1 or seq[n - p] = 0;
          dr := abs(src_rank[v] - src_rank[seq[n - p]]);
          if dr < near_w or abs(src_at[v] - src_at[seq[n - p]]) < 6 * 3600 then
            pen := pen + (case p when 1 then 1000 else 300 end) * (1 - least(dr, near_w) / near_w / 2);
          end if;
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



select public.frame_holiday_reorder(holiday) from public.frame_holiday_order;
