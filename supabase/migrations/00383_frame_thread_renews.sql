-- The family thread keeps a new photo up while people are talking about it (non-local-frame docs/software.md § What is
-- live, rule 5): a text sent while a new photo is live starts its hold over and holds it draw_hold_s, as a stroke does;
-- a tapback on it holds it react_hold_s, as a reaction does. Neither ever makes a picture live, renews one made live by a
-- mark, or says which version shows. An inline reply (target_guid) and a tapback count only on the live photo's message.
create or replace function public.frame_thread_renew() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare
  cur   public.frame_display;
  c     public.frame_clock;
  photo public.frame_media;
  ends  timestamptz;
begin
  select * into c from public.frame_clock where id;
  if new.sent_at < now() - make_interval(secs => greatest(c.draw_hold_s, c.react_hold_s)) then
    return null;                       -- an old message read late
  end if;
  select * into cur from public.frame_display where id for update;
  if not found or cur.mark or cur.kind not in ('arrival', 'resume') or cur.expires_at <= now() then
    return null;
  end if;
  select m.* into photo from public.frame_media m where m.attachment_guid = cur.guid;
  if not found or new.sent_at <= photo.sent_at then
    return null;                       -- the photo's own caption, or a message from before it
  end if;
  if new.kind = 'reaction' then
    if new.post_guid is distinct from photo.message_guid
       and not public.frame_same_message(cur.guid, coalesce(new.attachment_guid, '')) then
      return null;
    end if;
    ends := public.frame_slot_ceil(new.sent_at + make_interval(secs => c.react_hold_s));
  else
    if new.target_guid is not null and new.target_guid <> photo.message_guid then
      return null;
    end if;
    ends := greatest(public.frame_slot_ceil(new.sent_at + make_interval(secs => c.draw_hold_s)),
                     public.frame_hold_until(new.sent_at));
  end if;
  if ends <= cur.expires_at then
    return null;
  end if;
  perform set_config('frame.mark', '1', true);
  update public.frame_display set kind = 'resume', expires_at = ends where id;
  perform set_config('frame.mark', '', true);
  return null;
exception when others then
  raise warning 'frame_thread_renew: % : %', new.guid, sqlerrm;
  return null;
end $$;
revoke all on function public.frame_thread_renew() from public, anon, authenticated;
drop trigger if exists frame_thread_renew on public.frame_messages;
create trigger frame_thread_renew after insert on public.frame_messages
  for each row execute function public.frame_thread_renew();
