-- The family thread's stickers are stored as WebP, which holds transparency and animation (non-local-frame watcher/sticker.py).
update storage.buckets
set allowed_mime_types = allowed_mime_types || array['image/webp']
where id = 'non-local-frame' and not ('image/webp' = any(allowed_mime_types));
