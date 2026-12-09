-- nutrition: the nutrition-track server (repo nutrition-track; Fly nutrition-track, on demand). It reads and
-- writes only its own gnl_* tables.
do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' and tablename like 'gnl\_%' loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('create policy %I on public.%I for all to authenticated using (public.is_service(''nutrition'')) '
                   'with check (public.is_service(''nutrition''))', 'svc_nutrition_' || t, t);
  end loop;
end $$;
