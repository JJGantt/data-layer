-- A frame may remove only its own tapbacks; the client also filters by author, but RLS is authoritative.
grant delete on public.frame_reactions to authenticated;
create policy frame_reactions_remove_own on public.frame_reactions
  for delete to authenticated using (public.is_frame() and author = auth.uid());
