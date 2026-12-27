-- The one-way copy of his Nutri-Track account (README § The Nutri-Track mirror). A copied row carries the app's own id
-- in `external_id`, and only rows that carry one are ever written here, so nothing logged any other way can be changed.
alter table public.nutrition_entries add column if not exists external_id text;
alter table public.sets add column if not exists external_id text;
create unique index if not exists nutrition_entries_external_id_key on public.nutrition_entries (external_id);
create unique index if not exists sets_external_id_key on public.sets (external_id);

-- changes: [{kind: 'entry' | 'set', id, row}], `row` null for one deleted in the app. Each lands or fails by itself:
-- `applied` has the ids that landed, `failed` the others with why.
create or replace function public.nutri_track_apply(changes jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  c jsonb; r jsonb; ext text; ex int;
  applied jsonb := '[]'; failed jsonb := '[]';
begin
  for c in select * from jsonb_array_elements(changes) loop
    begin
      if coalesce(c->>'id', '') = '' or c->>'kind' is null or c->>'kind' not in ('entry', 'set') then
        raise exception 'not a change';
      end if;
      ext := 'nutri-track:' || (c->>'id'); r := nullif(c->'row', 'null'::jsonb);
      if c->>'kind' = 'entry' then
        if r is null then
          delete from nutrition_entries where external_id = ext;
        else
          insert into nutrition_entries (id, external_id, date, occurred_at, name, quantity, calories, protein_g, carbs_g,
              fat_g, veg_g, dark_green_g, fruit_g, logged, ingredients, staged)
            values (gen_random_uuid()::text, ext, r->>'day', r->>'occurred_at', r->>'name', 1, (r->>'calories')::real,
              (r->>'protein_g')::real, (r->>'carbs_g')::real, (r->>'fat_g')::real, (r->>'veg_g')::real,
              (r->>'dark_green_g')::real, (r->>'fruit_g')::real, r->>'logged_at', r->'ingredients', (r->>'staged')::boolean)
            on conflict (external_id) do update set date = excluded.date, occurred_at = excluded.occurred_at,
              name = excluded.name, calories = excluded.calories, protein_g = excluded.protein_g, carbs_g = excluded.carbs_g,
              fat_g = excluded.fat_g, veg_g = excluded.veg_g, dark_green_g = excluded.dark_green_g, fruit_g = excluded.fruit_g,
              logged = excluded.logged, ingredients = excluded.ingredients, staged = excluded.staged;
        end if;
      elsif r is null then
        delete from sets where external_id = ext;
      else
        select id into ex from exercise_catalog where lower(name) = lower(trim(r->>'exercise'));
        if ex is null then   -- one made in the app: added with its categories and muscle map
          insert into exercise_catalog (name, categories)
            values (trim(r->>'exercise'), array(select jsonb_array_elements_text(r->'categories'))) returning id into ex;
          insert into exercise_muscles (name, exercise_id, muscle, contribution)
            select trim(r->>'exercise'), ex, m.key, m.value::real from jsonb_each_text(r->'muscles') m;
        end if;
        insert into sets (external_id, occurred_at, exercise, exercise_id, weight_lbs, reps, note)
          values (ext, r->>'occurred_at', r->>'exercise', ex, (r->>'weight_lbs')::real, (r->>'reps')::int, r->>'note')
          on conflict (external_id) do update set occurred_at = excluded.occurred_at, exercise = excluded.exercise,
            exercise_id = excluded.exercise_id, weight_lbs = excluded.weight_lbs, reps = excluded.reps, note = excluded.note;
      end if;
      applied := applied || jsonb_build_array(c->>'id');
    exception when others then
      failed := failed || jsonb_build_array(jsonb_build_object('id', c->>'id', 'kind', c->>'kind', 'error', sqlerrm));
    end;
  end loop;
  return jsonb_build_object('applied', applied, 'failed', failed);
end $$;
revoke all on function public.nutri_track_apply(jsonb) from public, anon, authenticated;
grant execute on function public.nutri_track_apply(jsonb) to service_role;
