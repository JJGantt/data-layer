-- gmail-watcher's marker per mail it has handled (its README § Marks), in a table of its own. In app_settings they
-- outgrew it: Supabase answers at most 1000 rows, so a read of the whole table (the hub's settings) lost real settings
-- once the markers passed that, and each mail was broadcast twice to everything subscribed to app_settings.
create table public.mail_marks (
  key        text primary key,            -- <handler>_<gmail id>
  value      text not null,               -- what became of the mail, or who is working on it
  updated_at timestamptz not null default now()
);
alter table public.mail_marks enable row level security;       -- service key only
revoke all on public.mail_marks from anon, authenticated;
create index mail_marks_updated_at on public.mail_marks (updated_at);
create trigger mail_marks_set_updated_at before update on public.mail_marks
  for each row execute function public.set_updated_at();

create function public.is_mail_mark(k text) returns boolean language sql immutable set search_path = '' as
$$ select k ~ '^(triage_mail|mail_watch_msg|tuya_mail|twilio_mail|frame_mail)_' $$;

insert into public.mail_marks (key, value, updated_at)
  select key, value, updated_at from public.app_settings where public.is_mail_mark(key);
delete from public.app_settings a using public.mail_marks m where m.key = a.key;

-- Until every watcher runs the code that marks here, one still on the old code marks app_settings. Each side's insert
-- is skipped when the other already holds the mail, which both read as "already handled". Dropped once both run it.
-- As its owner, so a limited login writing a setting needs no right on either table's marks.
create function public.mail_mark_once() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'mail_marks' then
    if exists (select 1 from public.app_settings where key = new.key) then return null; end if;
  elsif public.is_mail_mark(new.key) and exists (select 1 from public.mail_marks where key = new.key) then
    return null;
  end if;
  return new;
end $$;
revoke all on function public.is_mail_mark(text), public.mail_mark_once() from public, anon, authenticated;
create trigger mail_mark_once before insert on public.mail_marks for each row execute function public.mail_mark_once();
create trigger mail_mark_once before insert on public.app_settings for each row execute function public.mail_mark_once();
