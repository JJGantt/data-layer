-- Non-Local Frame: the live texts' two admin settings (non-local-frame docs/captions.md § Live texts on the frames),
-- set on the admin frame's Texts panel: how long after a photo was sent a text still shows over it, and the widest a
-- text bubble may be, in panel pixels.
alter table public.frame_clock
  add column text_window_s integer not null default 3600 check (text_window_s between 60 and 86400),
  add column text_width integer not null default 600 check (text_width between 200 and 1200);

create or replace function public.frame_set_texts(window_s integer, width integer)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set text_window_s = window_s, text_width = width,
         updated_at = now(), updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
end $$;

revoke all on function public.frame_set_texts(integer, integer) from public, anon;
grant execute on function public.frame_set_texts(integer, integer) to authenticated;
