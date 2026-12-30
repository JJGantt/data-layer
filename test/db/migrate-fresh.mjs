// Build the test database's schema the way production got it: every migration, in order. Any
// migration that fails to apply fails the run, so a migration that only works on the live project is
// caught here.
//
// Provided first: a stub of the `storage` schema, which belongs to Supabase's storage service rather
// than to Postgres; this image does not run it, and four migrations insert buckets and policies into
// it. The stub has only the columns those migrations use. Likewise auth.jwt() and realtime.send().
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { databaseUrl } from './db.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'supabase', 'migrations');

async function connect() {
  // The image initialises itself and restarts Postgres once on first boot, so wait for a server that
  // has finished: one that answers and already has Supabase's roles.
  const deadline = Date.now() + 90_000;
  for (;;) {
    const c = new pg.Client({ connectionString: databaseUrl() });
    try {
      await c.connect();
      const { rows } = await c.query("select 1 from pg_roles where rolname = 'service_role'");
      if (rows.length) return c;
      await c.end();
    } catch { await c.end().catch(() => {}); }
    if (Date.now() > deadline) throw new Error('test database did not come up');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const client = await connect();
const { rows } = await client.query("select to_regclass('public.desk_sessions') is not null as built");
if (rows[0].built) {
  console.error('migrate-fresh: the database already has the schema; it must be a fresh one');
  process.exit(1);
}
await client.query(`
  create schema if not exists storage;
  create table if not exists storage.buckets (
    id text primary key, name text not null, public boolean default false,
    file_size_limit bigint, allowed_mime_types text[]);
  create table if not exists storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text);
  -- As on the live project: signed-in users hold the grants, and the policies decide.
  alter table storage.objects enable row level security;
  grant usage on schema storage to anon, authenticated, service_role;
  grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;
  -- Supabase's auth.jwt(), which policies read the caller's claims through; tests set the claims
  -- with set_config('request.jwt.claims', ...).
  create schema if not exists auth;
  do $$ begin
    if to_regprocedure('auth.jwt()') is null then
      create function auth.jwt() returns jsonb language sql stable as
        'select coalesce(nullif(current_setting(''request.jwt.claims'', true), ''''), ''{}'')::jsonb';
      grant usage on schema auth to anon, authenticated, service_role;
      grant execute on function auth.jwt() to anon, authenticated, service_role;
    end if;
  end $$;
  -- Supabase Realtime's realtime.send(), which functions broadcast through (00271, 00280); the Realtime
  -- service creates it, so where this image lacks it a stand-in records each broadcast in a
  -- realtime.messages with the columns the real one has, which tests read to see what was sent (00297).
  create schema if not exists realtime;
  -- Who is subscribed to what, which the Realtime service also creates: frame_listening reads it (00427).
  create table if not exists realtime.subscription (
    subscription_id uuid not null default gen_random_uuid(), entity regclass not null, claims jsonb not null default '{}',
    created_at timestamp not null default now());
  do $$ begin
    if to_regprocedure('realtime.send(jsonb, text, text, boolean)') is null then
      create table if not exists realtime.messages (
        topic text not null, extension text not null default 'broadcast', payload jsonb, event text,
        private boolean default false, inserted_at timestamp not null default now(),
        id uuid not null default gen_random_uuid());
      create function realtime.send(payload jsonb, event text, topic text, private boolean default true)
        returns void language sql security definer as
        'insert into realtime.messages (payload, event, topic, private) values (payload, event, topic, private)';
      grant usage on schema realtime to anon, authenticated, service_role;
      grant execute on function realtime.send(jsonb, text, text, boolean) to anon, authenticated, service_role;
    end if;
  end $$;
`);
const failed = [];
for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  try { await client.query(readFileSync(join(dir, f), 'utf8')); }
  catch (e) { failed.push(`${f}: ${e.message}`); }
}
await client.end();
if (failed.length) {
  console.error(`migrate-fresh: ${failed.length} migrations did not apply:\n  ${failed.join('\n  ')}`);
  process.exit(1);
}
