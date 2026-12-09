-- feeder: petlibro-mcp's collector (Pi, Mac fallback) and its MCP. It claims and marks feed commands
-- (and is woken by realtime on them), records feeds, and mirrors the feeder's own device_status row.
-- It never inserts a command and never touches another device's status.
grant select, update on public.feeder_commands to authenticated;
create policy svc_feeder_commands on public.feeder_commands for all to authenticated
  using (public.is_service('feeder')) with check (public.is_service('feeder'));

grant select, insert on public.feeder_feeds to authenticated;
create policy svc_feeder_feeds on public.feeder_feeds for all to authenticated
  using (public.is_service('feeder')) with check (public.is_service('feeder'));

grant select, insert, update on public.device_status to authenticated;
create policy svc_feeder_device_status on public.device_status for all to authenticated
  using (public.is_service('feeder') and device = 'cat-feeder')
  with check (public.is_service('feeder') and device = 'cat-feeder');
