-- frame_media_before leaves out photos taken off the frames, which no frame will ever show.
create or replace function public.frame_media_before(t timestamptz)
returns table (attachment_guid text, sent_at timestamptz, status text)
language sql stable security definer set search_path = public as $$
  select m.attachment_guid, m.sent_at, m.status
  from public.frame_media m
  where public.is_frame()
    and m.chat = 'chat81956748488973819'
    and m.sent_at < t and m.sent_at >= t - interval '10 minutes'
    and m.attachment_guid not like 'import-%'
    and m.removed_at is null
$$;
