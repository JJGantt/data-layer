-- frame_media: Supabase's default privileges give anon and authenticated every verb on a new public
-- table, leaving RLS as the only guard. A frame only ever reads, so that is all the client roles get.
revoke all on public.frame_media from anon, authenticated;
grant select on public.frame_media to authenticated;
