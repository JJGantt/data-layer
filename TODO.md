# TODO

- **One realtime channel per drive, not per step.** `until()` in `src/handoff.ts` opens a fresh channel
  for every `drive_screen` step. When a join takes over ~1.5 s, the 3 s drive backstop reads the answer
  before the settle re-read does. That is logged as the `reached open before realtime delivered it`
  occurrence (about 1 in 10 drive steps on Fly, in bursts), and each step pays a channel join. The fix: hold one
  channel per handoff from `open` to `close`, and let each step wait on the row's `seq` from it. That
  removes the race and the per-step join. Ship it while no drive is open: a data-mcp redeploy on Fly
  cuts a live drive session's tools.

- **Roomba on the Pi.** The Pi has been unreachable since 2026-11-22, so the Roomba is answered only by
  the Mac's home agent, and every request is reported as a fallback win. When the Pi is back: copy the
  `ROOMBA_*` and `IROBOT_*` lines from the Mac's `data-layer/.env` into the Pi's (or run
  `python3 roomba/fetch-cloud.py 10.0.0.15` there), let `pull-repos` rebuild data-layer (it needs
  `npm install` for the new `mqtt` dependency), restart data-http, and check `roomba status` answers
  with no fallback error. Then delete this item.
