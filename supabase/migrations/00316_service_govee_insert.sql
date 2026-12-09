-- sync_devices.py upserts govee_devices (a new lamp is an insert), so the govee service login needs insert
-- as well as select and update; svc_govee_devices (00310) already covers it.
grant insert on public.govee_devices to authenticated;
