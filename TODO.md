# TODO

- **Butter in the copied egg plates: Jared's to answer.** He said on 2027-01-01 that he has had no butter for over a month; it was
  last bought 2026-08-07. 21 "Eggs and bagel plate" entries from 2026-11-24 to 2026-12-21 still carry 3 g of it (21.7 cal each),
  each copied from the one before. Asked: take it out of those, and from which date? Change none until he says. Until
  then the next "my usual" copies it again.
- **`frame_photo_marks` made fast: waits for Jared's go-ahead** (a schema change). The mirror station's page asks it for its
  six photos on every change: about 0.9 s and 1.1 million buffer reads, because for each photo and stroke it searches all of
  `frame_holiday_media` again. It grows with drawings and special-day pictures, and past 8 s PostgREST cancels it (HTTP 500,
  `57014`). Written as below it takes about 7 ms; compared on the live data 2026-12-31, the newest 40 photos give the same
  227 rows either way. The migration is `00426`'s function with the `drawing` part's
  `from p cross join c join frame_strokes s on …` replaced by:

      from p cross join c
      join (select q.guid, q.guid as drawn_on from p q
            union select q.guid, v.guid from p q join frame_holiday_media v on v.source_guid = q.guid) d on d.guid = p.guid
      join frame_strokes s on s.attachment_guid = d.drawn_on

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
