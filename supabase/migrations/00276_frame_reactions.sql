-- Family frame: reactions (iMessage's tapbacks) placed on photos with a long press (non-local-frame
-- docs/software.md, Reactions). One row per reaction; every frame shows it on the photo it was placed on, or on
-- that child's crop in baby mode, for as long as that stays on screen, and hears it over realtime (its sound).
-- x, y are fractions of the whole photo, or with `child` set, of that child's crop cut for `orient`.
create table public.frame_reactions (
  id              uuid primary key default gen_random_uuid(),
  attachment_guid text not null references public.frame_media (attachment_guid) on delete cascade,
  child           text,
  orient          text check (orient in ('landscape', 'portrait')),
  kind            text not null check (kind in ('heart', 'like', 'dislike', 'haha', 'emphasis', 'question')),
  x               real not null,
  y               real not null,
  author          uuid not null default auth.uid(),
  created_at      timestamptz not null default now(),
  check ((child is null) = (orient is null))
);
create index frame_reactions_created on public.frame_reactions (created_at);

alter table public.frame_reactions enable row level security;
revoke all on public.frame_reactions from anon, authenticated;
grant select, insert on public.frame_reactions to authenticated;
create policy frame_reactions_read on public.frame_reactions
  for select to authenticated using (public.is_frame());
create policy frame_reactions_add on public.frame_reactions
  for insert to authenticated with check (public.is_frame() and author = auth.uid());

alter publication supabase_realtime add table public.frame_reactions;
