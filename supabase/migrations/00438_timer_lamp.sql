-- Timers on the floor lamp (README § Timers on the floor lamp): which machine is driving the lamp, and how the lamp
-- was before a timer took it, so whichever machine finishes can put it back.
create table public.timer_lamp (
  light   text primary key,       -- govee_devices.key
  holder  text,                   -- the machine driving it, null when none is
  beat_at timestamptz,            -- the holder's last sign of life; stale means another machine may take it
  before  jsonb,                  -- the lamp's state before the timer, until it is put back
  yielded text                    -- the timer (id@moment) during which he changed the lamp himself: nobody shows it again
);
alter table public.timer_lamp enable row level security;
revoke all on public.timer_lamp from anon, authenticated;
insert into public.timer_lamp (light) values ('floor_lamp');

-- Take the lamp, or keep it (the holder's beat). No row when another machine holds it and is alive.
create function public.timer_lamp_take(p_light text, p_holder text, p_stale_s numeric) returns setof public.timer_lamp
language sql security invoker set search_path = public as $$
  update public.timer_lamp set holder = p_holder, beat_at = now()
   where light = p_light
     and (holder is null or holder = p_holder or beat_at is null or beat_at < now() - make_interval(secs => p_stale_s::float8))
  returning *;
$$;

-- The row with its holder's age by the database's clock, since the machines' clocks differ.
create function public.timer_lamp_state(p_light text) returns table (holder text, before jsonb, yielded text, age_s float8)
language sql stable security invoker set search_path = public as $$
  select holder, before, yielded, extract(epoch from now() - beat_at)::float8 from public.timer_lamp where light = p_light;
$$;
revoke all on function public.timer_lamp_take(text, text, numeric), public.timer_lamp_state(text) from public, anon, authenticated;
grant execute on function public.timer_lamp_take(text, text, numeric), public.timer_lamp_state(text) to service_role;
