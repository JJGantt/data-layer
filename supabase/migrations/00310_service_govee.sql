-- govee: the Govee lights MCP (Mac, Pi) reads the roster, and its bin/govee-login saves each lamp's
-- IoT topic. The inventory sync that inserts rows runs inside jared-voice on the service key.
grant select, update on public.govee_devices to authenticated;
create policy svc_govee_devices on public.govee_devices for all to authenticated
  using (public.is_service('govee')) with check (public.is_service('govee'));
