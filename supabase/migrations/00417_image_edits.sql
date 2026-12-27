-- The hub's /image-edit page (status-hub docs/IMAGE-EDIT.md): the selected part of a photo on its way to the image
-- model (`<uuid>-in.jpg`) and the edit that came back (`<uuid>-out.png`). Private, reached only with the service key,
-- and emptied by the hub of anything a day old. Requests are `home_requests` rows of kind `image_edit`.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('image-edits', 'image-edits', false, 20971520, array['image/jpeg', 'image/png'])
  on conflict (id) do nothing;
