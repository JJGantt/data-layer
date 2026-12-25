-- Non-Local Frame: a holiday's best versions come round more often (non-local-frame docs/holidays.md § The best ones
-- more often). frame_holiday_best names them; every play order written for their holiday gets one of them after each
-- ordinary entry, from the entry after the one on screen, so about every other slot is one. The ordinary entries keep
-- their order and all still play. No row for a holiday, or none of its rows ready: its order is left as it was made.
create table public.frame_holiday_best (
  guid     text primary key references public.frame_holiday_media (guid) on delete cascade,
  added_at timestamptz not null default now()
);
alter table public.frame_holiday_best enable row level security;
revoke all on public.frame_holiday_best from anon, authenticated;

create or replace function public.frame_holiday_weave_best() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  b_guid  text[];                 -- the best versions, their originals' sent times and their treatments
  b_at    double precision[];
  b_look  text[];
  b_last  integer[];              -- where each last played in the order being made
  g_guid  text[];                 -- the same of the holiday's ready versions, to read the entries beside a place
  g_at    double precision[];
  g_look  text[];
  total   integer := cardinality(new.guids);
  now_pos integer;
  seq     text[];
  starts  integer[] := '{}';
  i       integer;
  k       integer;
  p       integer;
  x       integer;
  pick    integer;
begin
  -- An upsert runs the insert trigger first and hands its result to the update trigger: woven once, by the update.
  if tg_op = 'INSERT' and exists (select 1 from frame_holiday_order o where o.holiday = new.holiday) then
    return new;
  end if;
  select array_agg(h.guid order by md5(h.guid)), array_agg(coalesce(extract(epoch from f.sent_at), 0) order by md5(h.guid)),
         array_agg(coalesce(h.casting ->> 'treatment', '') order by md5(h.guid))
    into b_guid, b_at, b_look
    from frame_holiday_best b
    join frame_holiday_media h on h.guid = b.guid and h.holiday = new.holiday and h.status = 'ready'
    left join frame_media f on f.attachment_guid = h.source_guid;
  if b_guid is null or coalesce(total, 0) = 0 then
    return new;
  end if;
  select array_agg(h.guid order by h.guid), array_agg(coalesce(extract(epoch from f.sent_at), 0) order by h.guid),
         array_agg(coalesce(h.casting ->> 'treatment', '') order by h.guid)
    into g_guid, g_at, g_look
    from frame_holiday_media h left join frame_media f on f.attachment_guid = h.source_guid
   where h.holiday = new.holiday and h.status = 'ready';

  -- What has played and the entry on screen stay where they are.
  now_pos := greatest(1, least(total, floor(extract(epoch from clock_timestamp()) / new.slot_s)::bigint - new.start_slot + 1));
  seq := new.guids[1:now_pos];
  b_last := array_fill(-1000, array[cardinality(b_guid)]);
  for k in 1 .. cardinality(b_guid) loop
    b_last[k] := coalesce((select max(n) from unnest(seq) with ordinality u(g, n) where g = b_guid[k]), -1000);
  end loop;
  select coalesce(array_agg(s order by s), '{}') into starts from unnest(new.round_starts) s where s <= now_pos;

  for i in now_pos + 1 .. total loop
    exit when cardinality(seq) >= total;
    -- The best version that played longest ago, kept off its own ordinary entry (the last 6 and the next 3), and
    -- never beside a photo sent within six hours of its own or one in the same treatment. None fits: none here.
    pick := 0;
    p := array_position(g_guid, seq[cardinality(seq)]);
    x := array_position(g_guid, new.guids[i]);
    for k in 1 .. cardinality(b_guid) loop
      continue when b_last[k] > cardinality(seq) - 6 or b_guid[k] = any(new.guids[i:i + 2]);
      if pick > 0 then
        continue when b_last[k] >= b_last[pick];
      end if;
      continue when abs(b_at[k] - g_at[p]) < 21600 or abs(b_at[k] - g_at[x]) < 21600
                 or (b_look[k] <> '' and (b_look[k] = g_look[p] or b_look[k] = g_look[x]));
      pick := k;
    end loop;
    if pick > 0 then
      seq := seq || b_guid[pick];
      b_last[pick] := cardinality(seq);
    end if;
    if i = any(new.round_starts) then
      starts := starts || (cardinality(seq) + 1);
    end if;
    seq := seq || new.guids[i];
    k := array_position(b_guid, new.guids[i]);
    if k is not null then
      b_last[k] := cardinality(seq);
    end if;
  end loop;
  new.guids := seq;
  new.round_starts := starts;
  return new;
end $$;
revoke all on function public.frame_holiday_weave_best() from public, anon, authenticated;

create trigger frame_holiday_weave_best before insert or update on public.frame_holiday_order
  for each row execute function public.frame_holiday_weave_best();

-- A best version named or taken off: its holiday's order is made again at once, keeping what played and what is up.
create or replace function public.frame_holiday_best_changed() returns trigger
language plpgsql security definer set search_path = public as $$
declare h text;
begin
  for h in select distinct m.holiday from changed c join frame_holiday_media m using (guid) where m.status = 'ready' loop
    perform frame_holiday_reorder(h);
  end loop;
  return null;
end $$;
revoke all on function public.frame_holiday_best_changed() from public, anon, authenticated;
create trigger frame_holiday_best_added after insert on public.frame_holiday_best
  referencing new table as changed for each statement execute function public.frame_holiday_best_changed();
create trigger frame_holiday_best_dropped after delete on public.frame_holiday_best
  referencing old table as changed for each statement execute function public.frame_holiday_best_changed();
