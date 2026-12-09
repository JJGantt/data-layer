-- Service logins: a service that needs only a few tables signs in as its own auth user rather than
-- holding the service key (README § Service logins; users made by bin/make-service-user, never by
-- sign-up, which is off). Its user carries app_metadata {role: service, svc: <name>}; app_metadata is
-- writable only with the service key, so the claim cannot be forged by the user itself.
--
-- Also drops hub_sessions.secret_sha256: the hub reads and writes only secret_mac since 00308.

alter table public.hub_sessions drop column if exists secret_sha256;

create or replace function public.is_service(name text)
returns boolean
language sql
stable
as $$
  select coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'service'
     and auth.jwt() -> 'app_metadata' ->> 'svc' = name
$$;
revoke all on function public.is_service(text) from public, anon;
grant execute on function public.is_service(text) to authenticated, service_role;

-- surf: surf-report's collector on the Pi (capture, materialize, water). Upserts, so it needs read too.
grant select, insert, update on public.surf_snapshots, public.surf_hours, public.water_readings to authenticated;
create policy svc_surf_snapshots on public.surf_snapshots for all to authenticated
  using (public.is_service('surf')) with check (public.is_service('surf'));
create policy svc_surf_hours on public.surf_hours for all to authenticated
  using (public.is_service('surf')) with check (public.is_service('surf'));
create policy svc_surf_water on public.water_readings for all to authenticated
  using (public.is_service('surf')) with check (public.is_service('surf'));
