-- Non-Local Frame: "More info" on a holiday version's paragraph sends the subject's article to a person's phone
-- (non-local-frame docs/holidays.md § Labelling the day), and a flag reason for a version that does not look like its
-- style (docs/software.md § The flag).
--
-- A link is one push to one person: a frame or the companion app calls frame_send_link, which queues it in
-- frame_push_outbox with its title and address in `payload` and wakes the game server (web/push.py), which sends it
-- to that person's phones. frame_push_recipients says which people have a phone registered, so a frame can dim the
-- others.
alter table public.frame_push_outbox add column payload jsonb;
alter table public.frame_push_outbox drop constraint frame_push_outbox_notice_check;
alter table public.frame_push_outbox add constraint frame_push_outbox_notice_check
  check (notice is null or notice in ('invite', 'start', 'turn', 'link'));

create or replace function public.frame_send_link(p_recipient text, p_title text, p_url text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  if p_recipient is null or p_recipient !~ '^p-[a-z]+$' then
    raise exception 'invalid recipient' using errcode = '22023';
  end if;
  if p_url is null or p_url !~ '^https://' or length(p_url) > 2000 then
    raise exception 'invalid url' using errcode = '22023';
  end if;
  if p_title is null or btrim(p_title) = '' or length(p_title) > 300 then
    raise exception 'invalid title' using errcode = '22023';
  end if;
  insert into public.frame_push_outbox (recipient, notice, payload)
  values (p_recipient, 'link', jsonb_build_object('title', btrim(p_title), 'url', p_url));
  perform public.frame_push_wake('link');
end $$;
revoke all on function public.frame_send_link(text, text, text) from public, anon;
grant execute on function public.frame_send_link(text, text, text) to authenticated;

create or replace function public.frame_push_recipients() returns setof text
language sql stable security definer set search_path = public as $$
  select distinct recipient from public.frame_push_devices where app = 'phone' and public.is_frame();
$$;
revoke all on function public.frame_push_recipients() from public, anon;
grant execute on function public.frame_push_recipients() to authenticated;

alter table public.frame_dislikes drop constraint frame_dislikes_reason_check;
alter table public.frame_dislikes add constraint frame_dislikes_reason_check
  check (reason in ('me', 'someone', 'ai', 'theme', 'style', 'nostyle', 'match', 'other'));

create or replace function public.frame_dislike_media(guid text, reason text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  who text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
  version boolean;
  n int;
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  if reason not in ('me', 'someone', 'ai', 'theme', 'style', 'nostyle', 'match', 'other') then
    raise exception 'unknown reason %', reason using errcode = '22023';
  end if;
  version := exists (select 1 from public.frame_holiday_media h where h.guid = frame_dislike_media.guid);
  if version then
    update public.frame_holiday_media h set status = 'removed'
     where h.guid = frame_dislike_media.guid and h.status = 'ready';
    get diagnostics n = row_count;
  else
    update public.frame_media m set status = 'removed', removed_at = now(), removed_by = who
     where m.attachment_guid = frame_dislike_media.guid and m.status = 'ready';
    get diagnostics n = row_count;
    if n > 0 then
      perform realtime.send(jsonb_build_object('guid', frame_dislike_media.guid), 'removed', 'non-local-frame', false);
    end if;
  end if;
  insert into public.frame_dislikes (guid, holiday, reason, frame, removed)
  values (frame_dislike_media.guid, version, reason, who, n > 0);
  return n > 0;
end $$;
