-- litter: the Litter-Robot watcher on Fly (litter-robot-watcher). It appends to litter_events, reads its
-- own history back at start, and keeps the robot's device_status row (keyed by its serial, LR4…).
grant select, insert on public.litter_events to authenticated;
create policy svc_litter_events on public.litter_events for all to authenticated
  using (public.is_service('litter')) with check (public.is_service('litter'));

create policy svc_litter_device_status on public.device_status for all to authenticated
  using (public.is_service('litter') and device like 'LR4%')
  with check (public.is_service('litter') and device like 'LR4%');
