-- Non-Local Frame: the live photo's hold (non-local-frame docs/captions.md § Live texts on the frames). Live texts show
-- only over the photo whose hold is running, so the photo window is gone; texts, reactions and tapbacks renew that hold
-- as a drawing does, for draw_hold_s, which is now 30 minutes. The Texts panel sets only the bubble width.
alter table public.frame_clock drop column text_window_s;
alter table public.frame_clock alter column draw_hold_s set default 1800;
update public.frame_clock set draw_hold_s = 1800 where id;

drop function public.frame_set_texts(integer, integer);
create function public.frame_set_texts(width integer)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  update public.frame_clock
     set text_width = width,
         updated_at = now(), updated_by = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '')
   where id;
end $$;

revoke all on function public.frame_set_texts(integer) from public, anon;
grant execute on function public.frame_set_texts(integer) to authenticated;
