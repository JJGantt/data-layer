-- Non-Local Frame: a stroke, a reaction or a thread tapback taken back takes back the time it added (non-local-frame
-- docs/software.md § What is live, rule 4). The hold's end is worked out again from what is left: every other mark on the
-- photo, and on a new photo its own arrival hold and what the thread said. The picture never goes at once: with nothing
-- left it stays about one slot more (to the slot boundary nearest one slot from now), and an end is only ever brought
-- nearer, never pushed on.
-- `began_at`: when the hold running began, which is where a new photo's own hold is counted from.
alter table public.frame_display add column if not exists began_at timestamptz;

create or replace function public.frame_display_hold()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare
  live boolean;
begin
  if current_setting('frame.mark', true) = '1' then
    return new;                        -- frame_mark's own write: its picture and its end stand
  end if;
  live := tg_op = 'UPDATE' and old.kind in ('arrival', 'resume') and old.expires_at > now();
  if new.kind in ('arrival', 'resume') then
    if live and public.frame_same_message(old.guid, new.guid) then
      new.expires_at := old.expires_at;
      new.version := old.version; new.mark := old.mark; new.pinned_until := old.pinned_until;
      if old.pinned_until > now() then
        new.guid := old.guid; new.kind := old.kind;      -- a mark holds this very picture
      end if;
      return new;
    end if;
    -- A live hold is only ever replaced by a new photo: a resume of another picture, or an arrival a device announces
    -- late, over a mark's hold leaves it.
    if live and (new.kind = 'resume' or (old.mark and not exists (
         select 1 from public.frame_media m where m.attachment_guid = new.guid
            and coalesce(m.claimed_at, m.sent_at) > now() - interval '10 minutes'))) then
      return old;
    end if;
    new.expires_at := public.frame_hold_until(now());
    new.began_at := now();
  end if;
  new.version := null; new.mark := false; new.pinned_until := null;
  return new;
end $$;

create or replace function public.frame_mark(picture text, secs integer, restart boolean default false)
returns boolean language plpgsql security definer set search_path to 'public' as $$
declare
  cur   public.frame_display;
  src   text;
  c     public.frame_clock;
  pin   timestamptz := now() + make_interval(secs => secs);
  ends  timestamptz := public.frame_slot_ceil(now() + make_interval(secs => secs));
  day_end timestamptz;
  live  boolean;
  row_guid text;
begin
  select h.source_guid into src from public.frame_holiday_media h where h.guid = picture and h.status = 'ready';
  if src is null and not exists (select 1 from public.frame_media m where m.attachment_guid = picture and m.status = 'ready') then
    return false;
  end if;
  select * into cur from public.frame_display where id for update;
  if not found then
    return false;
  end if;
  live := cur.kind in ('arrival', 'resume') and cur.expires_at > now();
  if live and cur.pinned_until > now() and coalesce(src, picture) is distinct from
     coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = cur.version), cur.version) then
    return false;                      -- another picture was marked first
  end if;
  if live and not cur.mark then
    if not public.frame_same_message(cur.guid, coalesce(src, picture)) then
      return false;                    -- a new photo is live
    end if;
    ends := greatest(cur.expires_at, ends);
    if restart then ends := greatest(ends, public.frame_hold_until(now())); end if;
    pin := greatest(pin, cur.pinned_until);
    -- A turn a moment before the hold ends would only be seen as a flicker: the picture stays to the end instead.
    if ends - pin <= interval '60 seconds' then pin := ends; end if;
    row_guid := coalesce(src, picture);
    if not exists (select 1 from public.frame_media m where m.attachment_guid = row_guid) then return false; end if;
  elsif live then
    ends := greatest(cur.expires_at, ends);
    pin := ends;
    row_guid := cur.guid;
  else
    select * into c from public.frame_clock where id;
    if c.fake_date is null and (select p.holiday from public.frame_slot_pick(now()) p) is not null then
      day_end := ((now() at time zone 'America/New_York')::date + 1)::timestamp at time zone 'America/New_York';
      ends := least(ends, day_end);
    end if;
    pin := ends;
    row_guid := public.frame_row_guid(picture, cur.guid);
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display
     set guid = row_guid, kind = 'resume', version = picture, mark = (not live or cur.mark),
         pinned_until = pin, expires_at = ends, began_at = case when live then cur.began_at else now() end
   where id;
  perform set_config('frame.mark', '', true);
  return true;
end $$;

create or replace function public.frame_unmark(picture text) returns boolean
language plpgsql security definer set search_path to 'public' as $$
declare
  cur     public.frame_display;
  c       public.frame_clock;
  shown   text;               -- the photo held, whichever of its pictures is up
  photo   public.frame_media;
  natural_end timestamptz;
  marks   timestamptz;        -- the end the marks left give
  pins    timestamptz;        -- and the end of the version they pin
  base    timestamptz;        -- a new photo's own hold, with the thread's texts and tapbacks
  ends    timestamptz;
  pin     timestamptz;
begin
  select * into cur from public.frame_display where id for update;
  if not found or cur.kind not in ('arrival', 'resume') or cur.expires_at <= now() then
    return false;
  end if;
  select * into c from public.frame_clock where id;
  shown := coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = coalesce(cur.version, cur.guid)),
                    cur.version, cur.guid);
  if picture is not null
     and coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = picture), picture) <> shown then
    return false;
  end if;
  select public.frame_slot_ceil(now() + make_interval(secs => p.slot_s / 2.0)) into natural_end
    from public.frame_slot_pick(now()) p;
  select max(case when cur.mark or not k.stroke then public.frame_slot_ceil(k.at + k.held)
                  else greatest(public.frame_slot_ceil(k.at + k.held), public.frame_hold_until(k.at)) end),
         max(k.at + k.held)
    into marks, pins
    from (select s.attachment_guid as on_picture, s.created_at as at, make_interval(secs => c.draw_hold_s) as held, true as stroke
            from public.frame_strokes s where s.created_at > now() - interval '2 hours'
          union all
          select coalesce(r.version_guid, r.attachment_guid), r.created_at, make_interval(secs => c.react_hold_s), false
            from public.frame_reactions r where r.created_at > now() - interval '2 hours') k
   where coalesce((select h.source_guid from public.frame_holiday_media h where h.guid = k.on_picture), k.on_picture) = shown;
  if not cur.mark then
    select m.* into photo from public.frame_media m where m.attachment_guid = shown;
    base := public.frame_hold_until(coalesce(cur.began_at, photo.claimed_at, cur.updated_at));
    select greatest(base, max(case when t.kind = 'reaction'
             then public.frame_slot_ceil(t.sent_at + make_interval(secs => c.react_hold_s))
             else greatest(public.frame_slot_ceil(t.sent_at + make_interval(secs => c.draw_hold_s)),
                           public.frame_hold_until(t.sent_at)) end))
      into base
      from public.frame_messages t
     where t.sent_at > greatest(photo.sent_at, now() - interval '2 hours')
       and case when t.kind = 'reaction'
                then t.post_guid is not distinct from photo.message_guid
                     or public.frame_same_message(cur.guid, coalesce(t.attachment_guid, ''))
                else t.target_guid is null or t.target_guid = photo.message_guid end;
  end if;
  ends := least(cur.expires_at, greatest(marks, base, natural_end));
  pin := case when cur.version is null then cur.pinned_until
              when cur.mark then ends
              else least(cur.pinned_until, ends, greatest(pins, natural_end)) end;
  if ends = cur.expires_at and pin is not distinct from cur.pinned_until then
    return false;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends, pinned_until = pin where id;
  perform set_config('frame.mark', '', true);
  return true;
end $$;
revoke all on function public.frame_unmark(text) from public, anon, authenticated;

-- Taking a mark back never fails because of its hold: that is a warning, as a mark's is (00382).
create or replace function public.frame_mark_taken_back() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare r jsonb := to_jsonb(old);
begin
  perform public.frame_unmark(case when tg_table_name = 'frame_messages' then null
                                   else coalesce(r ->> 'version_guid', r ->> 'attachment_guid') end);
  return null;
exception when others then
  raise warning 'frame_mark_taken_back: % %: %', tg_table_name, coalesce(r ->> 'id', r ->> 'guid'), sqlerrm;
  return null;
end $$;
revoke all on function public.frame_mark_taken_back() from public, anon, authenticated;
drop trigger if exists frame_stroke_taken_back on public.frame_strokes;
create trigger frame_stroke_taken_back after delete on public.frame_strokes
  for each row execute function public.frame_mark_taken_back();
drop trigger if exists frame_reaction_taken_back on public.frame_reactions;
create trigger frame_reaction_taken_back after delete on public.frame_reactions
  for each row execute function public.frame_mark_taken_back();
drop trigger if exists frame_tapback_taken_back on public.frame_messages;
create trigger frame_tapback_taken_back after delete on public.frame_messages
  for each row when (old.kind = 'reaction') execute function public.frame_mark_taken_back();
