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
- **Two watch fixes went live on 2026-12-28 without Jared's approval: his to keep or undo.** Migration 00418 (a watch's
  offline sets are logged in any order) was applied by a push of another migration, because `migrate.sh` applies every
  pending file. The `workset` function's fix for an edit on a resent report (`resent.mjs`) shipped with a deploy of that
  function. To undo 00418, restore `workset_report_to_set()` from the migration before it; the added
  `workset_reports.waiting` column is harmless without it.
- **Branch `access-fixes` still waits for his approval**: its migration must be renumbered, since 00419 is now
  `00419_crash_symbols.sql`.
