# TODO

- **Pruning old uploaded files** (transcripts and shared pictures grow about 2 GB a week): Jared is still deciding. Delete nothing until he has.
- **Roomba on the Pi.** The Pi has been unreachable since 2026-11-22, so the Roomba is answered only by
  the Mac's home agent, and every request is reported as a fallback win. When the Pi is back: copy the
  `ROOMBA_*` and `IROBOT_*` lines from the Mac's `data-layer/.env` into the Pi's (or run
  `python3 roomba/fetch-cloud.py 10.0.0.15` there), let `pull-repos` rebuild data-layer (it needs
  `npm install` for the new `mqtt` dependency), restart data-http, and check `roomba status` answers
  with no fallback error. Then delete this item.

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

- **Failures and tests still missing.**
  - Reads that can pass PostgREST's 1000-row cap without paging lose rows silently. Only the reads known to grow page.
  - `src/handoffAgent.ts` `macWindow` carries on typing when raising the window failed.
  - `thermostat.ts` reading `runtime.signals` has no test.
  - Only the MacBook makes the daily Supabase dump, so a day it is offline at 04:15 has none (2026-12-23).
