# TODO

- **Database memory: Jared's decision.** life-data froze for 54 s on 2026-12-27 (health WATCHLIST, "Supabase
  freezes for most of a minute"). Its machine has 2 GB of memory and 1 GB of swap; the swap is 99%
  full, with about 480 MB of memory still available. Six of seven sampled minutes
  moved almost nothing; one (14:01 to 14:02 Eastern) read 333 MB from the system disk and pushed 30 MB more into swap,
  while a few diagnostic queries ran: programs being thrown out of memory and read back, a small version of a freeze.
  No query or connection count of ours explains it (30 connections, 814 MB database, no statement near the
  limit). The choices: watch it (the responder now records the memory and reports a freeze); restart the
  database, free, about a minute down, clears swap that took under 12 days to fill; or 4 GB compute, about $60 a month
  instead of $15, with a short restart. Recommended: restart once at a quiet hour, and buy memory only if a
  freeze comes back with a reading that shows memory short.

- **Pruning old uploaded files** (transcripts and shared pictures grow about 2 GB a week): Jared is still deciding. Delete nothing until he has.
- **Redeploy `jared-desk-fly` once it holds no session.** Sessions hosted there start their own copy of
  this server from the image, which predates `start_session` taking `machine: 'fly'` (c015a2c) and the
  2026-12-27 audit fixes. `voice-pipeline/fly-desk/deploy.sh`, only while `get_sessions` shows nothing
  on Fly: a deploy restarts the machine and cuts off whatever runs there. It also ships voice-pipeline
  234912e, which ends the false `launching on Fly despite a shortage` reports; after the deploy, make
  those errors again: `~/repos/health/responder/bin/ops unwatch "fly|fly-desk|[pi-desk] launching on Fly despite a shortage: NMB free, need NMB (N for it, N for N running to reach their budgets, N reserve)"`.
  Do the same for the four resume watches, the same line with `launching` replaced by `resuming <name>`, for
  `hub-claude-config-myNqqN`, `hub-gmail-watcher-myNfqb`, `hub-litter-robot-myNkgb` and `hub-nutrition-track-myNuN`.
  Then delete this item.

- **Failures and tests still missing.**
  - Only the MacBook makes the daily Supabase dump, so a day it is offline at 04:15 has none (2026-12-23).
  - The `workset` function answers a resent report with the row already stored and drops a `corrected_reps` or
    `deleted` that came with it. No pushed Workset build sends those with a report; fix it before one does.
  - README has no section for the Nutri-Track mirror (00416, `supabase/functions/nutri-track`), which both point to.
