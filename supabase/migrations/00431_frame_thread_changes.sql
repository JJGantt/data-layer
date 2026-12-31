-- Non-Local Frame (non-local-frame docs/captions.md § Edited and unsent, § GIFs): what happens to a message of the family
-- thread after it is sent, and a GIF sent in it.

-- A GIF sent in the thread is a text whose picture this is: {path (in the non-local-frame bucket), w, h, frames}. Its
-- `text` is the words sent with it, or null.
alter table public.frame_messages add column gif jsonb;

-- A message unsent in the thread: its photos come off every frame and app as Delete photo takes one off
-- (frame_remove_media, 00385), one still being processed included (its claim goes, so the Mac on it cannot make it ready),
-- its text or tapback goes, and a caption that was that text goes from its photos. Answers {photos, messages, captions},
-- `captions` the posts whose caption changed, for the watcher to lay out again.
create or replace function public.frame_unsend(p_guid text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  shown  text[];
  photos int;
  gone   int;
  posts  text[];
  g      text;
begin
  if coalesce(auth.jwt() ->> 'role', '') = 'authenticated' and not public.is_service('frame-mac') then
    raise exception 'not the photo watcher' using errcode = '42501';
  end if;
  select coalesce(array_agg(m.attachment_guid), '{}') into shown
    from public.frame_media m where m.message_guid = p_guid and m.status = 'ready';
  update public.frame_media m
     set status = 'removed', removed_at = now(), removed_by = 'unsent',
         claimed_by = case when m.status = 'processing' then 'unsent' else m.claimed_by end
   where m.message_guid = p_guid and m.status <> 'removed';
  get diagnostics photos = row_count;
  update public.frame_holiday_media h set status = 'removed' where h.source_guid = any(shown) and h.status = 'ready';
  foreach g in array shown loop
    perform realtime.send(jsonb_build_object('guid', g), 'removed', 'non-local-frame', false);
  end loop;
  with cleared as (
    update public.frame_media m set caption = null, caption_message = null where m.caption_message = p_guid
    returning m.message_guid)
  select coalesce(array_agg(distinct c.message_guid), '{}') into posts from cleared c;
  delete from public.frame_messages t where t.guid = p_guid;
  get diagnostics gone = row_count;
  return jsonb_build_object('photos', photos, 'messages', gone, 'captions', to_jsonb(posts));
end $$;
revoke all on function public.frame_unsend(text) from public, anon;
grant execute on function public.frame_unsend(text) to authenticated, service_role;

-- A text that goes takes back the time it added to a new photo's hold, as a tapback does (00389).
drop trigger if exists frame_tapback_taken_back on public.frame_messages;
create trigger frame_tapback_taken_back after delete on public.frame_messages
  for each row execute function public.frame_mark_taken_back();
