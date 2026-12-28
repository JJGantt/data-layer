# Working in data-layer

Things that will bite you, none of them visible from the code you are about to edit.

## It runs from `dist/`, not `src/`

Every consumer loads the build: sessions run `dist/mcp.js` (which runs `dist/mcpServer.js`), the Pi's `data-http.service` runs
`dist/http.js`. A source change does nothing until `npm run build`. If a change appears to have no
effect, check that first.

On the Pi, `data-http.service` runs the checkout at `~/data-layer`, not `~/repos/data-layer` where
sessions work. Restarting it after pushing from `~/repos/data-layer` restarts the OLD build: a new
request kind is then refused (`unknown kind …`) until `pull-repos` pulls, installs, builds and
restarts it on its own. To ship to data-http at once:
`cd ~/data-layer && git pull --ff-only && npm ci && npm run build && sudo systemctl try-restart data-http`.
`try-restart`, never `restart`: data-http is sometimes stopped on purpose (while the Pi is the frame
bench, `~/.claude/CLAUDE.md` on the Pi says so), and `restart` would start it.

## `now()` is not the current time

Under the voice worker it returns **the moment the user started speaking** — `voice-pipeline`'s
`worker.py` writes `voice_requests.capture_start` to the file named by `DATA_TS_FILE` at the start of
every command, and `helpers.now()` re-reads it per call. That is deliberate: a set logged by voice
belongs at the user's rest-clock reference, not thirty seconds later once transcription and routing have
finished.

It is a file rather than an env value because the worker's MCP session is warm (below): a value in the
environment freezes at the first command's timestamp and stamps every later write with it.

**Always use `helpers.now()` and `helpers.today()`.** A module with its own clock helper skips the
override and stamps voice-logged data late, so that table disagrees with every other.

## An exercise is named by its id, never by a string

`log_set`, `update_set` and `set_rep_watcher` take `exercise_id` from `get_workout_catalog`. There is
no name matching anywhere and none should be added: anything willing to accept a near miss will
eventually write a set against the wrong exercise, and every volume figure derives from that
association.

`upsert_catalog_exercise` is the one place a string names an exercise, because naming is what it is
for; it matches exactly, and returns the new id to log against.

`sets.exercise` still exists and still holds the name, but it is DERIVED — the `sets_resolve_exercise`
trigger fills it from `exercise_id` on every write, so it cannot disagree with the catalog. It is
still there because the hub reads it; it goes away when the hub reads the id instead. A writer that
passes only a name (the hub, 00046's watch-report trigger) still works and gets the right id, and an
unknown name raises rather than writing an orphan row.

## A list is named by its id, and `list_items.list_name` is derived

`lists.id` ('l_grocery') is the key; `list_items.list_id` is the reference; `lists.name` is a label
that can be edited without moving a row. Write `list_id` and nothing else — `list_name` is filled by
the `list_items_resolve_list` trigger, the same arrangement as `sets.exercise` and `exercise_id`, and
sending both is how the two get a chance to disagree.

`add_to_list` will NOT create a list, deliberately: if an unrecognised name could mean "start a new
list", a typo would fork one silently. Creation is `create_list` alone, which leaves `list_id` a closed
set the tool schema ships as an `enum`.

Do not add name matching to get around this. It is the `exercise_id` rule again, and for the same
reason: anything willing to accept a near miss eventually writes to the wrong list, and the write
looks entirely successful. The trigger raises on a name it cannot resolve, so PostgREST will not do it
either.

## A time the user stated is stored verbatim

Timestamp columns hold **naive local wall-clock** — `now()` writes `toEastern(new Date())`, with no
zone on it. When a value is a wall-clock reading the user gave you, validate its shape and store it
as is: `workouts.normalizeSetTime()` and `lists.checkCompletedAt()` are the pattern — strict parse,
round-trip through `Date` to reject `2026-02-30` and `25:00`, no conversion. Any conversion moves a
"1:51pm" by the whole UTC offset, and because a stated time is usually being compared against
something (a rest gap, a deadline), the shift silently changes the answer rather than breaking
anything visibly. `helpers.ts` keeps its UTC conversion private for that reason.

## A database error is thrown, never read as empty

supabase-js answers a failed query with `{ data: null, error }`. Code that reads only `data` then takes a
failed write for a finished one ("Done", "Logged: nothing.") and a failed read for "nothing there". The
life-data modules (`lists`, `workouts`, `nutrition`, `recipes`, `health`, `surf`, `shopping`, `pantry`,
`itemLocations`) import `strictClient as getClient` from `client.ts`: every `from()` and `rpc()` query
through it throws on an error, so the tool handler reports it. A new module does the same. Where the plain
client is still used (`desk.ts`, the handoff and home agents), check `error` at every call, and for a read
that routing decides on use `desk.mustRead`. A write that replaces rows (a recipe's ingredients, an
exercise's muscle map) reads the old rows first and puts them back when the new ones do not go in.

## A query returns at most 1000 rows

Supabase's cap applies whatever `.limit()` says, and nothing marks the answer as cut. A read that can grow
past it goes through `allRows` (`src/paging.ts`), which pages with `.range()` until an empty page, over a query
ordered down to a unique column (without that, rows move between pages).

## Upserts null what they omit

`Prefer: resolution=merge-duplicates` overwrites every column in the payload — and a column left out
is set to null, not left alone. Send the columns you want preserved, even unchanged ones.

## Weekly volume is `muscle_volume()`, in Postgres

The window (training days on the 4am boundary), which muscles a set credits, the per-bout cap and the
targets (table `muscle_volume_targets`) are one SQL function (00156). `get_weekly_volume` and the hub's
muscle gauges (status-hub `server/lib/volume.js`) both read it, so a rule changes there and nowhere
else.

## A running session picks up a rebuild by itself

On the Mac sessions use the shared HTTP server (README § The shared data MCP), which swaps in a new
child on a build the same way and needs no restart either. Anything that acts for "this session" reads
`caller.ts`, never `process.env.HUB_SESSION_ID`, `process.cwd()` or `process.ppid`: in the shared server
those are the server's own. What follows is the stdio path, which the voice worker still uses.

Sessions and the voice worker start `dist/mcp.js` once and keep it for days. That file is only a
supervisor (`mcpSupervisor.ts`): it runs the real server, `dist/mcpServer.js`, as a child, and when a
build rewrites that file it swaps in a fresh child between calls, replaying the session's `initialize`
and sending `notifications/tools/list_changed`. So `npm run build` reaches every running session on
that machine within seconds, new tool descriptions included. The supervisor itself is the one piece a
running session never reloads: keep it small, and expect a change to it to reach a session only when
that session restarts.

A session that exits can close its end of the pipe before the supervisor reads its stdin `end`, so a
write in that gap (a reload's `list_changed`, a late answer) fails with EPIPE. The supervisor takes that
as the session leaving: it logs the occurrence `the session closed its pipe (EPIPE); shutting down` and
exits 0. The real server does the same when the supervisor goes first (`stdoutGone.ts`,
`the server's reader closed its pipe (EPIPE); shutting down`). Any other failure writing to the session
is an error.

A process started before this existed (any session older than the commit that added it) runs the old
single-process server and gets nothing until it restarts.

The same process lifetime is why nothing per-command may live in that subprocess's **environment** —
it freezes there. See `helpers.now()`, which reads its timestamp from a file for exactly this reason.

It also pins DATA, not just code. `tools/list` builds the `list_id` **enum** from the lists that exist
at connect time (`listRoster` in `mcpServer.ts`), so a list made after the worker started is not a legal
value in the schema that worker is holding until its client re-fetches the tools. The server sends
`notifications/tools/list_changed` on `create_list` and `delete_list`, but whether a client re-fetches
on it is the client's business.

## A new tool reaches voice only after the worker is redeployed

The voice router's allow-list (`ALL_TOOLS` in `voice-pipeline/worker/voice_worker/config.py`) admits the
whole `mcp__data` server, so a new data tool needs no entry there — unless it is session-only, in which
case it goes in `SESSION_TOOLS`. But Fly's `jared-voice-worker` claims first and bakes a copy of this
`src/` into its image, so a new tool is invisible to most voice turns until `voice-pipeline/fly-worker/deploy.sh`
runs.

## A session is named by number, not by id

`resolveSession` takes what the user actually says — "3", "status-hub" — or an id. The id to SAVE is the
permanent handle `s-<first 8 of claude_session_id>` (`sessionHandle`), which `get_sessions` prints: a
row id names one stretch of a conversation and is replaced at the next resume. Any of them resolves to
the conversation's current row, so a stale row id still reaches the session instead of reopening an
old stretch of it beside the live one. The numbering rule (active sessions by last
turn boundary, `active_at`, **1 is the most recently active**, running and parked interleaved — parking is not activity — one row per conversation) and the focus rule are `desk_sessions_state()` (migration 00157); `numberSessions`, `focusedSession` and the hub's `/api/sessions` all read it. Change either rule there. The number is a position in the current list, never identity — closing one renumbers the
rest, which is what keeps the list 1..N over what is actually open. An
ambiguous name returns the choices rather than picking one: ending or moving the wrong session is not
recoverable.

## API keys: a secret key, sent as `apikey`

Every server-side consumer holds the `servers_2026_12` secret key (`sb_secret_…`, role service_role) as its
`SUPABASE_KEY`; the restaurant menu app holds the `apps` publishable key (`sb_publishable_…`). The
Workset watch app holds no Supabase key at all (below). A secret key is not a JWT, and the gateway accepts it only in the **`apikey`
header** — `Authorization: Bearer` alone is a 401. Sending both (what supabase-js and every raw
fetch here do) works, and supabase-js 2.106+ and realtime-py 2.31 subscribe with it.

The `default` secret key is what Supabase injects into edge functions as `SUPABASE_SERVICE_ROLE_KEY`
(voice-fallback and workset run on it), so deleting it breaks both; the `default` publishable is
injected as `SUPABASE_ANON_KEY` and ships in no app. The legacy JWT `anon` / `service_role` keys are still
enabled only for the restaurant menu app's build on testers' phones; nothing else may go back to them.

## The Workset watch writes through the `workset` edge function

The watch app's source is public, so it carries no key. It sends its device token in `X-Device-Token`
to `supabase/functions/workset`, which accepts a token whose SHA-256 hex is in the function secret
`WORKSET_DEVICE_SHA256` (comma-separated, one per device) and then files or amends the report, reads
`workset_watcher()`, or stores a capture with the service role. Anon has no grant on any of these
(00160), so the function is the only way in and its rules are the access rules: a report takes only
`reps, occurred_at, session, algorithm` (and `corrected_reps` / `deleted`, when the wrist edited it before it
could be sent), and one with the same `occurred_at` and `reps` as a stored
report is answered with that row instead of stored again (the app resends what it never heard back about), with an edit the stored row lacks put on it (`resent.mjs`); an amendment only `corrected_reps` / `deleted`, on a report
from the last two hours; a capture never overwrites.

**A report is logged as whatever was armed when the set happened**, not when the report arrived, because the
watch keeps reports until it has a connection (00408). `set_watcher` is the one row that is written; a trigger
keeps each arming, with the time it covered, in `set_watcher_armings`, and `workset_report_to_set()` looks the
set's own time up there. The reports it kept arrive in no order, and an arming lapses ten minutes after its newest set, so one
still out of reach is marked `waiting` and logged when the set before it is (00418).

- **Failures reach the ops responder through it.** The app posts its failure lines to `POST log`
  (`ops.mjs` decides which are failures and forwards them as `client/workset`, as occurrences when
  `level: 'warn'`); the function reports its own thrown errors and storage 5xx as
  `supabase/workset-function`. Both use the function secrets `OPS_TOKEN` (the responder's token, the
  one in `~/.config/ops/env`) and `OPS_URLS` (`https://ops-responder.fly.dev`; the home standbys are
  not reachable from Supabase). `log` answers 502 when the responder did not take a batch, and the
  app keeps it to send again. Tests: `test/workset-ops.test.mjs`.
- Deploy: `supabase functions deploy workset`.
- A device's token lives in Workset's gitignored `Config/Secrets.xcconfig` (on the Mac that builds
  it). To add or rotate one, put the new token there and set the secret to the list of digests that
  should still work: `supabase secrets set --env-file <file holding WORKSET_DEVICE_SHA256=…>`. Never
  put a token or its digest on the command line or in git.

## Testing a write that takes several steps

`test/fakeRest.mjs` is an in-memory REST server the real modules run against: seed `db.tables`, refuse a
chosen request with `db.refuse`, and check what is left (`test/writes.test.mjs`). Call it before importing
anything from `dist`, or the client is built for the live project.

## Conventions

- Migrations are numbered and append-only. Never edit one that has been applied; add another.
- **A new table in `public` has RLS on from the moment it exists**: the `enable_rls_on_new_table`
  event trigger (00154) turns it on, because a publishable key ships inside the restaurant menu app and
  acts as `anon`. With no policy that locks out every client key, which is the
  right default (service_role bypasses RLS). It also starts with **no privileges for anon or
  authenticated** (00307's event trigger), so a table a client genuinely reaches needs both its policy
  and an explicit `grant <verbs> … to <role>` after the create, only the verbs the policy covers
  (`test/db/client-grants.test.mjs` fails otherwise).
- **A bulk write to a table in the `supabase_realtime` publication sends one event per row to every
  subscriber.** Deleting 1,032 `app_settings` rows in one migration made the hub rebuild its dashboard 1,036
  times and time out for everyone. Check `pg_publication_tables` before an insert, update or delete of more
  than about a hundred rows; write it in batches with a pause between, or make sure each subscriber folds a
  burst into one run (status-hub `lib/atmost.js`).
- Apply them with `./migrate.sh`, from whichever machine wrote them.
- Transport files (`mcpServer.ts`, `http.ts`) hold no logic — put it in the domain module so the MCP and the
  HTTP API cannot disagree about what a write means.

## A tool that throws is reported

`mcpServer.ts` installs the ops reporter (service `data-mcp`). Any tool that throws, for any reason, is answered
with `isError: true` and reported to the responder. A `ValidationError` (a bad argument whose message
says how to fix the call, which the model then does) is reported as an occurrence, counted against its
watch; anything else is an error. Throw `ValidationError` only for input the caller can correct, never
for a failure of ours. Never catch inside a tool to turn a failure into a normal-looking answer. `desk.ts`
answers `{ ok: false, error }` instead of throwing, and its tools throw `toolFailure(r)` (`src/toolFailure.ts`) on one:
a refusal the caller can correct carries `input: true`, one with `saved` was already reported where it was dead-lettered
(so it is answered with `isError` and not reported twice), and anything else is an error.
