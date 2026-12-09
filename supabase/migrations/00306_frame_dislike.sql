-- Non-Local Frame: "I don't like this image" (non-local-frame docs/software.md § The flag). Every frame and every
-- companion-app sign-in, not only the admin's, can take the picture on screen off every frame and app, choosing a
-- reason first. What it takes is what the admin's Delete photo takes (00291): a holiday version alone, or a family
-- photo with every holiday version of it. Each removal is kept in frame_dislikes with who and why.
create table public.frame_dislikes (
  id bigint generated always as identity primary key,
  guid text not null,                -- frame_media.attachment_guid, or frame_holiday_media.guid for a version
  holiday boolean not null,          -- true when guid is a holiday version
  reason text not null check (reason in ('me', 'someone', 'ai', 'theme', 'other')),
  frame text not null,               -- the sign-in's app_metadata.frame (pi-<name> or phone-<person>)
  removed boolean not null,          -- false when it was already gone (another frame took it first)
  at timestamptz not null default now()
);
alter table public.frame_dislikes enable row level security;
-- Written only by frame_dislike_media; read with the service key.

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
  if reason not in ('me', 'someone', 'ai', 'theme', 'other') then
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
    update public.frame_holiday_media h set status = 'removed'
     where h.source_guid = frame_dislike_media.guid and h.status = 'ready';
    if n > 0 then
      perform realtime.send(jsonb_build_object('guid', frame_dislike_media.guid), 'removed', 'non-local-frame', false);
    end if;
  end if;
  insert into public.frame_dislikes (guid, holiday, reason, frame, removed)
  values (frame_dislike_media.guid, version, reason, who, n > 0);
  return n > 0;
end $$;

revoke all on function public.frame_dislike_media(text, text) from public, anon;
grant execute on function public.frame_dislike_media(text, text) to authenticated;
