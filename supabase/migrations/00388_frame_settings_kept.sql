-- Non-Local Frame: everything set on a frame is kept off its card, and every change to it is logged (non-local-frame
-- docs/software.md, Settings on the back end). frame_calibration gains `settings` (every choice in the frame's Settings
-- file but the mat's fit, which is `screen`) and `brightness` (the levels chosen on its slider). frame_settings_log has
-- each changed value before and after; `light` is left out, since the frame's learners move it by themselves.
alter table public.frame_calibration add column settings jsonb, add column brightness jsonb;

create table public.frame_settings_log (
  id    bigint generated always as identity primary key,
  frame text not null,
  at    timestamptz not null default now(),
  was   jsonb not null,
  now   jsonb not null
);
create index frame_settings_log_frame_at on public.frame_settings_log (frame, at desc);
alter table public.frame_settings_log enable row level security;
revoke all on public.frame_settings_log from anon, authenticated;

create or replace function public.frame_settings_logged() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  a jsonb := coalesce(old.settings, '{}') || coalesce(old.screen, '{}');
  b jsonb := coalesce(new.settings, '{}') || coalesce(new.screen, '{}');
  was_ jsonb; now_ jsonb;
begin
  if old.brightness is not null then a := a || jsonb_build_object('brightness', old.brightness); end if;
  if new.brightness is not null then b := b || jsonb_build_object('brightness', new.brightness); end if;
  if old.settings is null then     -- the first copy of a part is not a change to it
    b := b - array(select jsonb_object_keys(coalesce(new.settings, '{}')));
  end if;
  select coalesce(jsonb_object_agg(k, a -> k) filter (where a ? k), '{}'),
         coalesce(jsonb_object_agg(k, b -> k) filter (where b ? k), '{}')
    into was_, now_
    from (select jsonb_object_keys(a || b) as k) keys
   where a -> k is distinct from b -> k;
  if was_ <> '{}' or now_ <> '{}' then
    insert into frame_settings_log (frame, was, now) values (new.frame, was_, now_);
    delete from frame_settings_log where frame = new.frame and at < now() - interval '1 year';
  end if;
  return new;
end $$;
revoke all on function public.frame_settings_logged() from public, anon, authenticated;
create trigger frame_settings_logged after update on public.frame_calibration
  for each row execute function public.frame_settings_logged();

-- One function, its new arguments optional: a frame still on an older release sends only s and l.
drop function public.frame_set_calibration(jsonb, jsonb);
create function public.frame_set_calibration(s jsonb, l jsonb, p jsonb default null, b jsonb default null) returns void
language plpgsql security definer set search_path = public as $$
declare f text := coalesce(auth.jwt() -> 'app_metadata' ->> 'frame', '');
begin
  if not public.is_frame() then
    raise exception 'not a frame' using errcode = '42501';
  end if;
  if f = '' then return; end if;
  insert into public.frame_calibration as c (frame, screen, light, settings, brightness, updated_at)
  values (f, s, l, p, b, now())
  on conflict (frame) do update set screen = coalesce(excluded.screen, c.screen),
                                    light = coalesce(excluded.light, c.light),
                                    settings = coalesce(excluded.settings, c.settings),
                                    brightness = coalesce(excluded.brightness, c.brightness), updated_at = now();
end $$;
revoke all on function public.frame_set_calibration(jsonb, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.frame_set_calibration(jsonb, jsonb, jsonb, jsonb) to authenticated;
