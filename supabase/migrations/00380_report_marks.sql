-- What Jared marked on a report page (status-hub docs/HUB-INTERNALS.md, Marks on a page): one row per control the page
-- names, holding its latest value. The hub writes it for the page, which is sandboxed; the session that wrote the page
-- reads it. Service key only.
create table public.report_marks (
  report_id text not null references public.reports(id) on delete cascade,
  key       text not null check (length(key) between 1 and 100),
  value     text not null check (length(value) <= 2000),
  at        timestamptz not null default now(),
  primary key (report_id, key)
);
alter table public.report_marks enable row level security;
revoke all on public.report_marks from anon, authenticated;
alter publication supabase_realtime add table public.report_marks;
