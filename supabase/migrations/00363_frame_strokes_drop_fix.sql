-- A photo or holiday version deleted takes its strokes with it. The function is shared by both tables, and naming a
-- field the other table's row lacks (old.guid on frame_media) fails every delete, so the key is read through jsonb.
create or replace function public.frame_strokes_drop_with_picture() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.frame_strokes
   where attachment_guid = to_jsonb(old) ->> case when tg_table_name = 'frame_media' then 'attachment_guid' else 'guid' end;
  return old;
end $$;
