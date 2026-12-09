-- Non-Local Frame: the holiday director's targets as weights Jared sets in the admin gallery's Pipeline view
-- (non-local-frame faces/holiday_weights.py, docs/christmas.md § The casting ledger). A choice's target share is its
-- weight over the sum of its group's weights. The Mac's request worker reads them (service role) for every director
-- call; admin sign-ins read them and write them through frame_set_holiday_weights.
create table public.frame_holiday_weights (
  holiday text not null,
  grp text not null,
  key text not null,
  weight numeric not null check (weight >= 0),
  updated_at timestamptz not null default now(),
  primary key (holiday, grp, key)
);
alter table public.frame_holiday_weights enable row level security;
revoke all on public.frame_holiday_weights from anon, authenticated;
grant select on public.frame_holiday_weights to authenticated;
create policy frame_holiday_weights_admin_read on public.frame_holiday_weights
  for select to authenticated
  using (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true');

-- Sets several weights at once (one press, or Normalize's whole set): [{grp, key, weight}, ...].
create or replace function public.frame_set_holiday_weights(holiday text, weights jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not (public.is_frame() and coalesce(auth.jwt() -> 'app_metadata' ->> 'admin', '') = 'true') then
    raise exception 'not an admin frame' using errcode = '42501';
  end if;
  insert into public.frame_holiday_weights (holiday, grp, key, weight, updated_at)
  select frame_set_holiday_weights.holiday, w ->> 'grp', w ->> 'key', (w ->> 'weight')::numeric, now()
    from jsonb_array_elements(weights) w
  on conflict (holiday, grp, key) do update set weight = excluded.weight, updated_at = excluded.updated_at;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.frame_set_holiday_weights(text, jsonb) from public, anon;
grant execute on function public.frame_set_holiday_weights(text, jsonb) to authenticated;

alter publication supabase_realtime add table public.frame_holiday_weights;

-- The starting weights: the shares the director had, each group scaled so its largest is 10.
insert into public.frame_holiday_weights (holiday, grp, key, weight) values
  ('Christmas', 'treatment', 'styles', 7.0),
  ('Christmas', 'treatment', 'scenes', 3.0),
  ('Christmas', 'treatment', 'characters', 10.0),
  ('Christmas', 'styles', 'year_without_santa', 10.0),
  ('Christmas', 'styles', 'rudolph', 10.0),
  ('Christmas', 'styles', 'grinch_1966', 10.0),
  ('Christmas', 'styles', 'nightmare', 10.0),
  ('Christmas', 'styles', 'frosty', 10.0),
  ('Christmas', 'styles', 'christmas_carol', 10.0),
  ('Christmas', 'scenes', 'sleigh_ride', 10.0),
  ('Christmas', 'scenes', 'rooftop', 10.0),
  ('Christmas', 'scenes', 'chimney', 10.0),
  ('Christmas', 'scenes', 'north_pole_village', 10.0),
  ('Christmas', 'scenes', 'workshop', 10.0),
  ('Christmas', 'scenes', 'reindeer_stable', 10.0),
  ('Christmas', 'scenes', 'christmas_morning', 10.0),
  ('Christmas', 'scenes', 'gingerbread_village', 10.0),
  ('Christmas', 'scenes', 'polar_express_train', 10.0),
  ('Christmas', 'scenes', 'santa_visit', 10.0),
  ('Christmas', 'scenes', 'ice_rink', 10.0),
  ('Christmas', 'characters', 'christmas_figures', 10.0),
  ('Christmas', 'characters', 'one_character', 1.8),
  ('Christmas', 'roles_child', 'elf', 10.0),
  ('Christmas', 'roles_child', 'santa', 3.8),
  ('Christmas', 'roles_child', 'mrs_claus', 1.9),
  ('Christmas', 'roles_child', 'reindeer', 4.8),
  ('Christmas', 'roles_child', 'toy_soldier', 3.8),
  ('Christmas', 'roles_child', 'toymaker', 1.9),
  ('Christmas', 'roles_child', 'angel', 3.8),
  ('Christmas', 'roles_child', 'gingerbread', 5.7),
  ('Christmas', 'roles_child', 'nutcracker', 3.8),
  ('Christmas', 'roles_child', 'snowman', 2.9),
  ('Christmas', 'roles_child', 'jack_frost', 1.4),
  ('Christmas', 'roles_child', 'reindeer_handler', 1.0),
  ('Christmas', 'roles_child', 'heat_miser', 0.5),
  ('Christmas', 'roles_child', 'snow_miser', 0.5),
  ('Christmas', 'roles_child', 'grinch', 0.5),
  ('Christmas', 'roles_child', 'who', 1.0),
  ('Christmas', 'roles_child', 'other', 0.5),
  ('Christmas', 'roles_adult', 'santa', 10.0),
  ('Christmas', 'roles_adult', 'mrs_claus', 8.6),
  ('Christmas', 'roles_adult', 'elf', 6.7),
  ('Christmas', 'roles_adult', 'toymaker', 3.8),
  ('Christmas', 'roles_adult', 'reindeer_handler', 2.4),
  ('Christmas', 'roles_adult', 'jack_frost', 1.9),
  ('Christmas', 'roles_adult', 'toy_soldier', 1.9),
  ('Christmas', 'roles_adult', 'angel', 1.4),
  ('Christmas', 'roles_adult', 'reindeer', 1.4),
  ('Christmas', 'roles_adult', 'gingerbread', 2.9),
  ('Christmas', 'roles_adult', 'nutcracker', 2.9),
  ('Christmas', 'roles_adult', 'snowman', 1.4),
  ('Christmas', 'roles_adult', 'heat_miser', 0.5),
  ('Christmas', 'roles_adult', 'snow_miser', 0.5),
  ('Christmas', 'roles_adult', 'grinch', 0.5),
  ('Christmas', 'roles_adult', 'who', 0.5),
  ('Christmas', 'roles_adult', 'other', 0.5),
  ('Christmas', 'pets', 'costume', 10.0),
  ('Christmas', 'pets', 'real_antlers', 10.0),
  ('Christmas', 'pets', 'santa_hat', 5.0),
  ('Christmas', 'pets', 'gingerbread', 3.3),
  ('Christmas', 'pets', 'nutcracker', 3.3),
  ('Christmas', 'pets', 'other', 1.7),
  ('Christmas', 'snowman_hands', 'mittens', 10.0),
  ('Christmas', 'snowman_hands', 'twigs', 10.0),
  ('Christmas', 'snowman_nose', 'carrot', 10.0),
  ('Christmas', 'snowman_nose', 'own', 10.0),
  ('Christmas', 'snowman_pipe', 'pipe', 4.3),
  ('Christmas', 'snowman_pipe', 'none', 10.0)
;
