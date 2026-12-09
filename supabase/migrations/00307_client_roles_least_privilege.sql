-- The client roles (anon: the publishable keys in the apps; authenticated: the frames' logins) hold
-- only the table privileges a policy actually uses.
--
-- Supabase's default privileges give anon and authenticated every verb on every new public table. RLS
-- makes most of that inert, but not all of it: TRUNCATE is not governed by RLS at all, and a single
-- careless `using (true)` policy would open a table whose grants were never meant for a client. So:
--
--   * On each existing table or view, a client role keeps a verb only when a policy for that role
--     (or for PUBLIC) covers it; SELECT is also kept where an UPDATE or DELETE policy needs it to
--     find rows. TRUNCATE, TRIGGER and REFERENCES go everywhere. Column-level grants stay.
--   * A sequence behind a table the role can no longer insert into is revoked too.
--   * Every table and sequence created in public from now on starts with no client privileges
--     (event trigger below, beside 00154's RLS trigger). A table a client genuinely reaches grants
--     its verbs explicitly in its own migration, after the create.
--
-- service_role is untouched; it bypasses RLS and keeps every privilege.

do $$
declare
  t record;
  r text;
  covered text[];
  held text[];
  revoke_verbs text[];
begin
  for t in
    select c.oid, c.relname, c.relkind
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
  loop
    foreach r in array array['anon', 'authenticated'] loop
      select coalesce(array_agg(distinct v), '{}') into covered
      from pg_policies p,
           unnest(case p.cmd when 'ALL' then array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] else array[p.cmd] end) v
      where p.schemaname = 'public' and p.tablename = t.relname
        and p.roles && array[r, 'public']::name[];

      if covered && array['UPDATE', 'DELETE'] then
        covered := covered || array['SELECT'];
      end if;

      select coalesce(array_agg(v), '{}') into held
      from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) v
      where has_table_privilege(r, t.oid, v);

      -- Revoke verb by verb rather than ALL: a table-level revoke also removes that verb's column
      -- grants, and a column grant (bottles: the columns the menu app may write) is deliberate.
      -- held is table-level only, so a verb granted per column is never in it.
      select array['TRUNCATE', 'TRIGGER', 'REFERENCES'] || coalesce(array_agg(v), '{}') into revoke_verbs
      from unnest(held) v where not v = any (covered);

      execute format('revoke %s on public.%I from %I', array_to_string(revoke_verbs, ', '), t.relname, r);
    end loop;
  end loop;

  -- Sequences owned by a table column: the role needs them only to insert into that table.
  for t in
    select s.oid, s.relname seq, d.refobjid tbl
    from pg_class s
    join pg_namespace n on n.oid = s.relnamespace
    join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.deptype in ('a', 'i')
    where n.nspname = 'public' and s.relkind = 'S'
  loop
    foreach r in array array['anon', 'authenticated'] loop
      if not has_any_column_privilege(r, t.tbl, 'INSERT') then
        execute format('revoke all on sequence public.%I from %I', t.seq, r);
      end if;
    end loop;
  end loop;
end
$$;

create or replace function public.revoke_client_grants_on_new_table()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  obj record;
begin
  for obj in
    select * from pg_event_trigger_ddl_commands()
    where object_type in ('table', 'sequence') and schema_name = 'public'
  loop
    if obj.object_type = 'table' then
      execute format('revoke all on table %s from anon, authenticated', obj.object_identity);
    else
      execute format('revoke all on sequence %s from anon, authenticated', obj.object_identity);
    end if;
  end loop;
end;
$$;

revoke all on function public.revoke_client_grants_on_new_table() from public, anon, authenticated;

drop event trigger if exists revoke_client_grants_on_new_table;
create event trigger revoke_client_grants_on_new_table
  on ddl_command_end
  when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO', 'CREATE SEQUENCE')
  execute function public.revoke_client_grants_on_new_table();
