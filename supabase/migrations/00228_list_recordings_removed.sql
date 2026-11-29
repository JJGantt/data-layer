-- Removing a recording from a list item is reversible: the entry moves from `recordings` to
-- `removed_recordings`, stamped with `removed_at` (local wall clock, like `at`), and its object stays in
-- the `list-audio` bucket. The hub's hourly purge (status-hub lib/jobs.js) deletes the object and the
-- entry once it has been removed for seven days; until then `restore_list_recording` puts it back.

alter table public.list_items add column if not exists removed_recordings jsonb not null default '[]'::jsonb;

-- Detach one recording, by its object path. Returns the entry as it now sits in removed_recordings;
-- no row means no such (undeleted) item or no such recording on it.
create or replace function public.detach_list_recording(p_item text, p_path text, p_removed_at text, p_updated text)
returns jsonb
language plpgsql
as $$
declare
  rec jsonb;
begin
  select r into rec
    from public.list_items i, jsonb_array_elements(i.recordings) r
   where i.id::text = p_item and i.deleted = false and r->>'path' = p_path
     for update of i;
  if rec is null then return null; end if;
  rec := rec || jsonb_build_object('removed_at', p_removed_at);
  update public.list_items
     set recordings = (select coalesce(jsonb_agg(r order by o), '[]'::jsonb)
                         from jsonb_array_elements(recordings) with ordinality t(r, o)
                        where r->>'path' <> p_path),
         removed_recordings = coalesce(removed_recordings, '[]'::jsonb) || jsonb_build_array(rec),
         updated = p_updated
   where id::text = p_item;
  return rec;
end;
$$;

-- Put a removed recording back, in its original place by `at`. Returns the item's recordings after;
-- no row means no such item or no such removed recording on it.
create or replace function public.restore_list_recording(p_item text, p_path text, p_updated text)
returns jsonb
language plpgsql
as $$
declare
  rec jsonb;
  out jsonb;
begin
  select r into rec
    from public.list_items i, jsonb_array_elements(i.removed_recordings) r
   where i.id::text = p_item and i.deleted = false and r->>'path' = p_path
     for update of i;
  if rec is null then return null; end if;
  rec := rec - 'removed_at';
  update public.list_items
     set recordings = (select coalesce(jsonb_agg(r order by r->>'at', o), '[]'::jsonb)
                         from jsonb_array_elements(coalesce(recordings, '[]'::jsonb) || jsonb_build_array(rec))
                              with ordinality t(r, o)),
         removed_recordings = (select coalesce(jsonb_agg(r order by o), '[]'::jsonb)
                                 from jsonb_array_elements(removed_recordings) with ordinality t(r, o)
                                where r->>'path' <> p_path),
         updated = p_updated
   where id::text = p_item
  returning recordings into out;
  return out;
end;
$$;

-- The purge's last step, after it has deleted the objects: drop those entries from removed_recordings.
create or replace function public.forget_list_recordings(p_paths text[])
returns void
language sql
as $$
  update public.list_items
     set removed_recordings = (select coalesce(jsonb_agg(r order by o), '[]'::jsonb)
                                 from jsonb_array_elements(removed_recordings) with ordinality t(r, o)
                                where not (r->>'path' = any(p_paths)))
   where exists (select 1 from jsonb_array_elements(removed_recordings) r where r->>'path' = any(p_paths));
$$;

revoke all on function public.detach_list_recording(text, text, text, text) from public, anon, authenticated;
revoke all on function public.restore_list_recording(text, text, text) from public, anon, authenticated;
revoke all on function public.forget_list_recordings(text[]) from public, anon, authenticated;
