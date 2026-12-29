# TODO

- **Database memory: watch whether swap fills again.** The machine has 2 GB of memory and 1 GB of swap. A full swap
  is the suspected, unproven cause of a 54 s freeze (health WATCHLIST, "Supabase freezes for most of a minute"). It
  was restarted at 22:18 ET on 2026-12-28 (`bin/restart-db.sh`, a minute down): swap went from 99% full to empty and
  available memory from about 480 MB to 1.4 GB. Before that it filled in under 12 days. The responder reads the
  memory every 15 minutes and reports it when short. If a freeze comes back with a reading that shows memory short,
  the next step is 4 GB compute, about $60 a month instead of $15. A restart opens an incident at almost every
  service (38 this time); resolve the ones whose first and last sighting fall inside it.

- **Pruning old uploaded files** (transcripts and shared pictures grow about 2 GB a week): Jared is still deciding. Delete nothing until he has.
- **Two watch fixes went live on 2026-12-28 without Jared's approval: his to keep or undo.** Migration 00418 (a watch's
  offline sets are logged in any order) was applied by a push of another migration, because `migrate.sh` applies every
  pending file. The `workset` function's fix for an edit on a resent report (`resent.mjs`) shipped with a deploy of that
  function. To undo 00418, restore `workset_report_to_set()` from the migration before it; the added
  `workset_reports.waiting` column is harmless without it.
- **Branch `access-fixes` still waits for his approval**: its migration must be renumbered, since 00419 is now
  `00419_crash_symbols.sql`.
