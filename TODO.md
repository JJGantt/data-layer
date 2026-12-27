# TODO

- **Roomba on the Pi.** The Pi has been unreachable since 2026-11-22, so the Roomba is answered only by
  the Mac's home agent, and every request is reported as a fallback win. When the Pi is back: copy the
  `ROOMBA_*` and `IROBOT_*` lines from the Mac's `data-layer/.env` into the Pi's (or run
  `python3 roomba/fetch-cloud.py 10.0.0.15` there), let `pull-repos` rebuild data-layer (it needs
  `npm install` for the new `mqtt` dependency), restart data-http, and check `roomba status` answers
  with no fallback error. Then delete this item.

- **`frame_shown_versions` runs close to its 8 s limit.** The function (00349, 00379) takes 6.1 s over 30 days of
  `frame_shown_log` (33,657 rows), and the `authenticated` role's `statement_timeout` is 8 s: past it PostgREST answers
  500 and the holiday worker's day plan skips its later dates until the next tick. It joins every log row to
  `frame_holiday_media` and reads the large `casting` JSON once per log row. Grouping the log first takes 0.18 s and
  returned the same 892 rows (compared with `except` both ways). It waits for Jared's go-ahead (incident #2644).
  The migration, signature and grants unchanged:

  ```sql
  create or replace function public.frame_shown_versions(since timestamptz)
  returns table (guid text, holiday text, idea text, occasion text, first_at timestamptz)
  language sql stable security definer set search_path = public as $$
    select m.guid::text, m.holiday, m.casting ->> 'idea', m.casting ->> 'occasion', s.first_at
      from (select l.guid, min(l.at) as first_at
              from public.frame_shown_log l
             where l.at >= since
               and l.device <> 'emulator' and l.device not like 'phone-%' and l.device not like 'app:%'
             group by l.guid) s
      join public.frame_holiday_media m on m.guid::text = s.guid
     where coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' or public.is_service('frame-mac')
  $$;
  ```

  Then delete this item.

- **Redeploy `jared-desk-fly` once it holds no session.** Sessions hosted there start their own copy of
  this server from the image, which predates `start_session` taking `machine: 'fly'` (c015a2c) and the
  2026-12-27 audit fixes. `voice-pipeline/fly-desk/deploy.sh`, only while `get_sessions` shows nothing
  on Fly: a deploy restarts the machine and cuts off whatever runs there. It also ships voice-pipeline
  234912e, which ends the false `launching on Fly despite a shortage` reports; after the deploy, make
  those errors again: `~/repos/health/responder/bin/ops unwatch "fly|fly-desk|[pi-desk] launching on Fly despite a shortage: NMB free, need NMB (N for it, N for N running to reach their budgets, N reserve)"`.
  Do the same for the four resume watches, the same line with `launching` replaced by `resuming <name>`, for
  `hub-claude-config-myNqqN`, `hub-gmail-watcher-myNfqb`, `hub-litter-robot-myNkgb` and `hub-nutrition-track-myNuN`.
  Then delete this item.

- **Audit of 2026-12-27, what is left in the code.**
  - Actions on one handoff run concurrently (`handoffAgent.ts` `act`). Running them one after another needs
    each action checked against the screenshot it was made on (`handoff_actions.seq`), not the newest one,
    or a second tap lands on a screen he had not seen.
  - `mcpServer.ts`: several session handlers return a failure as ordinary text instead of throwing.
  - No tests yet for: `logSets`, `saveRecipe`, `setCart`/`recordOrder`, `setSurfAlarm`, the HTTP routes'
    status codes, `cancelPending`, `retryDeadLetter`, `onInserts` claim and defer.
