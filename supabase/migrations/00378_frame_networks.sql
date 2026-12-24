-- Non-Local Frame: Wi-Fi networks a frame saves by itself (non-local-frame docs/frame-updates.md, A house's Wi-Fi
-- sent to a frame). One row per frame and network, written with the service key (bin/send-wifi). A frame reads its own
-- rows only: phones are frame users too, so the policy goes by the name in the token, not by is_frame() alone.
create table public.frame_networks (
  frame      text not null,
  ssid       text not null,
  psk        text not null check (length(psk) between 8 and 64),
  updated_at timestamptz not null default now(),
  saved_at   timestamptz,           -- when the frame said it had this row's network on it
  primary key (frame, ssid)
);

alter table public.frame_networks enable row level security;
revoke all on public.frame_networks from anon, authenticated;
grant select on public.frame_networks to authenticated;
create policy frame_networks_own on public.frame_networks
  for select to authenticated
  using (public.is_frame() and frame = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', ''));

-- The frame's word that a row is dealt with. `at` is the updated_at it acted on, so a row changed meanwhile stays open.
create or replace function public.frame_network_saved(network text, at timestamptz) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  update public.frame_networks set saved_at = now()
   where frame = coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '') and ssid = network and updated_at = at;
end $$;

revoke all on function public.frame_network_saved(text, timestamptz) from public, anon;
grant execute on function public.frame_network_saved(text, timestamptz) to authenticated;
