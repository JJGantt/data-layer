-- Non-Local Frame: a holiday's play order (00323, 00324) spreads each tag through the round in proportion instead of
-- only keeping it off its last appearance. Each tag is due once every (versions / versions carrying it) entries; a
-- version is chosen for the tags that are most overdue and least too soon, weighted: the same original photo 100,
-- the same style 10, whole-photo style against characters in their own photo 10, roles and named people 0.3. Only
-- keeping tags apart front-loaded the styles into the start of each round and left a long run of characters after.
create or replace function public.frame_holiday_tags(source_guid text, casting jsonb) returns text[]
language sql immutable as $$
  select array['photo:' || source_guid]
      || case when coalesce(casting ->> 'treatment', '') not in ('', 'christmas_figures', 'one_character')
              then array['style:' || (casting ->> 'treatment'), 'kind:style']
              when casting ->> 'treatment' is not null then array['kind:characters'] else '{}'::text[] end
      || coalesce((select array_agg(distinct 'role:' || (c ->> 'role'))
                     from jsonb_array_elements(coalesce(casting -> 'cast', '[]'::jsonb)) c
                    where coalesce(c ->> 'role', '') not in ('', 'none', 'unchanged')), '{}'::text[])
      || coalesce((select array_agg(distinct 'who:' || (c ->> 'who'))
                     from jsonb_array_elements(coalesce(casting -> 'cast', '[]'::jsonb)) c
                    where (c ->> 'named') = 'true'), '{}'::text[])
$$;
create or replace function public.frame_holiday_tag_weight(tag text) returns double precision
language sql immutable as $$
  select case split_part(tag, ':', 1) when 'photo' then 100.0 when 'style' then 10.0 when 'kind' then 10.0 else 0.3 end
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
