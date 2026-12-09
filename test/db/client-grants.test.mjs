// What the client roles may touch (migration 00307). anon is the publishable keys inside the apps,
// authenticated is the frames' logins; neither may hold a table privilege that no policy uses, and
// neither may ever TRUNCATE, which RLS does not govern.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const CLIENTS = ['anon', 'authenticated'];

const asRole = async (c, role, sql, params = []) => {
  await c.query('savepoint s');
  await c.query(`set local role ${role}`);
  try {
    return await c.query(sql, params);
  } finally {
    await c.query('rollback to savepoint s');
  }
};

// Every (table, role, verb) a client holds at table level that no policy for that role covers.
// SELECT counts as covered where an UPDATE or DELETE policy needs it to find rows.
const UNUSED_GRANTS = `
  with rels as (
    select c.oid, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
  ), held as (
    select r.relname, role, verb from rels r, unnest($1::text[]) role,
      unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) verb
    where has_table_privilege(role, r.oid, verb)
  ), covered as (
    select p.tablename relname, role, v verb from pg_policies p, unnest($1::text[]) role,
      unnest(case p.cmd when 'ALL' then array['SELECT', 'INSERT', 'UPDATE', 'DELETE']
                        when 'UPDATE' then array['UPDATE', 'SELECT']
                        when 'DELETE' then array['DELETE', 'SELECT'] else array[p.cmd] end) v
    where p.schemaname = 'public' and p.roles && array[role, 'public']::name[]
  )
  select relname, role, verb from held except select relname, role, verb from covered
  order by 1, 2, 3`;

describe('client role privileges', () => {
  test('no client holds a table privilege that no policy of its uses', () => withRollback(async (c) => {
    const { rows } = await c.query(UNUSED_GRANTS, [CLIENTS]);
    assert.deepEqual(rows, []);
  }));

  test('no client can truncate, add triggers or reference any public table', () => withRollback(async (c) => {
    const { rows } = await c.query(`
      select c.relname, role, verb
      from pg_class c join pg_namespace n on n.oid = c.relnamespace, unnest($1::text[]) role,
        unnest(array['TRUNCATE', 'TRIGGER', 'REFERENCES']) verb
      where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
        and has_table_privilege(role, c.oid, verb)`, [CLIENTS]);
    assert.deepEqual(rows, []);
  }));

  test('a table created later starts with no client privileges, RLS on', () => withRollback(async (c) => {
    await c.query('create table public.grants_probe (id bigserial primary key, v text)');
    const { rows } = await c.query(`
      select role, has_table_privilege(role, 'public.grants_probe', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') t,
             has_sequence_privilege(role, 'public.grants_probe_id_seq', 'USAGE,SELECT,UPDATE') s
      from unnest($1::text[]) role`, [CLIENTS]);
    assert.deepEqual(rows, CLIENTS.map((role) => ({ role, t: false, s: false })));
    const rls = await c.query("select relrowsecurity from pg_class where oid = 'public.grants_probe'::regclass");
    assert.equal(rls.rows[0].relrowsecurity, true);
    for (const role of CLIENTS) {
      await assert.rejects(asRole(c, role, 'truncate public.grants_probe'), /permission denied/);
      await assert.rejects(asRole(c, role, 'select * from public.grants_probe'), /permission denied/);
    }
  }));

  test('a later migration can still grant a client what its policy needs', () => withRollback(async (c) => {
    await c.query('create table public.grants_probe (id bigserial primary key, v text)');
    await c.query('grant select on public.grants_probe to authenticated');
    await c.query('create policy p on public.grants_probe for select to authenticated using (true)');
    await c.query("insert into public.grants_probe (v) values ('x')");
    const { rows } = await asRole(c, 'authenticated', 'select v from public.grants_probe');
    assert.deepEqual(rows, [{ v: 'x' }]);
  }));

  test('the service role keeps every privilege', () => withRollback(async (c) => {
    const { rows } = await c.query(`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and not has_table_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE')`);
    assert.deepEqual(rows, []);
  }));

  // The menu app writes only these columns of a bottle as anon; the table-wide cleanup must keep them.
  test("the menu app's column grants on bottles survive", () => withRollback(async (c) => {
    const { rows } = await c.query(`
      select has_any_column_privilege('anon', 'public.bottles', 'INSERT') ins,
             has_any_column_privilege('anon', 'public.bottles', 'UPDATE') upd,
             has_table_privilege('anon', 'public.bottles', 'SELECT') sel`);
    assert.deepEqual(rows[0], { ins: true, upd: true, sel: true });
  }));
});
