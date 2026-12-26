-- Non-Local Frame: how each household's frame stands now (its modes, everything set on it, its screen black or not), for
-- the household's phones to show and change (non-local-frame docs/software.md § The app sets the frame). One row per
-- household, written only by that household's own frame, through frame_state_set, whenever any of it changes; a phone's
-- change goes to the frame, which does it and writes the row, and every phone of the household hears the row change.
create table public.frame_household_state (
  household text primary key,
  frame text not null,
  state jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.frame_household_state enable row level security;
revoke all on public.frame_household_state from anon, authenticated;
-- Every sign-in may ask (a page joins its realtime tables in one go, and one it may not select refuses the whole join);
-- only a frame or phone of the household is answered.
grant select on public.frame_household_state to authenticated;
create policy frame_household_state_own on public.frame_household_state for select to authenticated
  using (public.is_frame() and exists (select 1 from public.frame_households h
                                       where h.user_id = auth.uid() and h.household = frame_household_state.household));
alter publication supabase_realtime add table public.frame_household_state;

create function public.frame_state_set(s jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  f text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
  homes text[];
begin
  select array_agg(h.household) into homes from public.frame_households h where h.user_id = auth.uid();
  -- Not a phone, nor the emulator (in every household), nor the Mac's test frame (beside a real one in its household).
  if not public.is_frame() or f in ('', 'emulator', 'mac-dev') or f like 'phone-%' or coalesce(array_length(homes, 1), 0) <> 1 then
    raise exception 'not a household''s frame' using errcode = '42501';
  end if;
  if s is null or jsonb_typeof(s) <> 'object' then
    raise exception 'not a state' using errcode = '22023';
  end if;
  insert into public.frame_household_state as c (household, frame, state) values (homes[1], f, s)
  on conflict (household) do update set frame = excluded.frame, state = excluded.state, updated_at = now()
    where c.state is distinct from excluded.state or c.frame <> excluded.frame;
end $$;
revoke all on function public.frame_state_set(jsonb) from public, anon;
grant execute on function public.frame_state_set(jsonb) to authenticated;
