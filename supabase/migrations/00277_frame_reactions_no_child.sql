-- Reactions go only on the slideshow photo, never on a child's crop in baby mode: the child and orient columns go.
alter table public.frame_reactions drop column child, drop column orient;
