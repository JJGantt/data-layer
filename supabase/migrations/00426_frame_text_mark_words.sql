-- frame_photo_marks answers what a text says, as its `what`, for the mirror station's hold panel (non-local-frame docs/mirror.md).
-- What was done on each of `photos`, oldest first. `ends` is the end it gives the hold, null when it gives none.
create or replace function public.frame_photo_marks(photos text[])
returns table (guid text, at timestamptz, kind text, who uuid, sender text, what text, ends timestamptz)
language sql stable security definer set search_path = public as $$
  with held as (select * from frame_held()),
  c as (select * from frame_clock where id),
  p as (select m.attachment_guid as guid, m.message_guid, m.sent_at, h.guid is not null as held, coalesce(h.mark, false) as mark, h.began_at
          from frame_media m left join held h on h.guid = m.attachment_guid
         where m.attachment_guid = any (photos)),
  on_photo as (
    select p.guid, s.created_at as at, 'drawing' as kind, s.author as who, null::text as sender, s.tool as what,
           case when p.mark then c.draw_hold_s else c.live_mark_hold_s end as secs, p.held
      from p cross join c join frame_strokes s
        on s.attachment_guid = p.guid or s.attachment_guid in (select v.guid from frame_holiday_media v where v.source_guid = p.guid)
    union all
    select p.guid, r.created_at, 'reaction', r.author, null, r.kind,
           case when p.mark then c.react_hold_s else c.live_mark_hold_s end, p.held
      from p cross join c join frame_reactions r on r.attachment_guid = p.guid
    union all
    select p.guid, t.sent_at, 'tapback', null, t.sender, t.reaction,
           case when p.mark then c.react_hold_s else c.live_mark_hold_s end, p.held
      from p cross join c join frame_messages t
        on t.kind = 'reaction' and (t.attachment_guid = p.guid or (t.post_guid = p.message_guid and (t.attachment_guid is null or (p.held and not p.mark))))
    union all
    -- A text answers this photo's message, or, on a new photo while it is held, answers none and came after it.
    select p.guid, t.sent_at, 'text', null, t.sender, t.text, case when p.mark then null else c.text_hold_s end, p.held
      from p cross join c join frame_messages t
        on t.kind = 'text' and t.sent_at > p.sent_at
       and (t.target_guid = p.message_guid or (t.target_guid is null and p.held and not p.mark))
    union all
    select p.guid, p.began_at, 'arrival', null, null, null, null, p.held from p where p.held and not p.mark)
  select o.guid, o.at, o.kind, o.who, o.sender, o.what,
         case when not o.held then null when o.kind = 'arrival' then frame_hold_until(o.at)
              else frame_slot_ceil(o.at + make_interval(secs => o.secs)) end
    from on_photo o order by o.at
$$;
