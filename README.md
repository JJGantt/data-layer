# data-layer

Everything that reads or writes the personal life data (workouts, nutrition, lists, health) goes through here. Supabase is the store; this is
the only thing that talks to it directly, so behaviour lives in one place rather than in each caller.

Three entry points over the same modules:

| | what | who runs it |
|---|---|---|
| `dist/mcp.js` | the MCP tools | the voice worker's own copy, and any session not yet on the shared server, over stdio |
| `dist/mcpHttp.js` | the same MCP tools, ONE process shared by every session on the machine, over HTTP on `127.0.0.1:27196` (below) | launchd `com.jaredgantt.data-mcp` on the Mac |
| `dist/http.js` | JSON API on `127.0.0.1:27186` (`DATA_HTTP_HOST` to widen; bearer `DATA_HTTP_TOKEN` on every request, JSON bodies only), and with `HOME_AGENT=1` the Pi's home-network jobs (below) | `data-http.service` on the Pi; its one caller is gmail-watcher's Walmart handler |
| `dist/timerLampMain.js` | timers on the floor lamp, the last of three machines (§ Timers on the floor lamp) | Fly `jared-voice-worker`, beside the worker (voice-pipeline `fly-worker/entrypoint.sh`) |
| `dist/homeAgent.js` | the Mac's fallback for those home-network jobs | launchd `com.jaredgantt.home-agent` on the Mac (`launchd/`) |

Both run from `dist/`; `pull-repos` rebuilds after pulling, so a change made on one machine reaches
the other's sessions within about fifteen minutes. `CLAUDE.md` covers what to know before editing.

`dist/http.js` reports its errors and beats to the ops responder (health/responder) through
`ops_report.cjs`, a copy of that repo's reporter (edit it there). A request it rejects as invalid (400)
is answered, not reported; any other failure is `console.error`, which is what reports it.

## The shared data MCP

Each Claude session used to start its own copy of this server (about 60 MB on the Mac, 150 MB on the
Pi). `dist/mcpHttp.js` is one copy for every session on the machine, registered in `~/.claude.json` as

    "data": {"type": "http", "url": "http://127.0.0.1:27196/mcp",
             "headersHelper": "/Users/jaredgantt/repos/data-layer/bin/mcp-headers", "alwaysLoad": true}

- **Who is calling.** Tools that act for "this session" (follow_up's gate, request_handoff, publish_report,
  end_session on itself, start_session's re-dispatch refusal) read the caller from `src/caller.ts`, never
  from `process.env`. Over HTTP it comes from headers that `bin/mcp-headers` sends: Claude Code runs that
  script as a child of each session's claude process, in its cwd and environment, so it reports
  `$HUB_SESSION_ID`, the claude pid and the cwd. A static `headers` block cannot carry the pid or cwd,
  which is why it is a helper. The bearer token (`DATA_MCP_TOKEN` in `.env`) is read by the same script.
- **Front and child.** `mcpHttp.js` owns the port, checks Host and the token, and proxies to a child
  (`mcpHttpChild.js`) on a private unix socket. A build that rewrites `dist/mcpServer.js` starts a new
  child; once it listens, new requests go to it and the old one drains (calls in flight finish, then it
  exits). An open session's next request then gets 404 from the new child, and Claude Code initializes
  again, retries the call and re-reads `tools/list`: new code and tool descriptions reach every session
  with no call lost. A build whose child fails to start leaves the old child serving and is reported.
- **Environment.** It runs under launchd, not a session, so it has only what the plist and `.env` give
  it: the plist sets `PATH` and `CLAUDE_BIN`; the hub token comes from status-hub's `.env` (`hub.ts`).
- **Failures** report as service `data-mcp` (the child's tool errors, as with stdio) and the front beats
  every 60 s while a request through it reaches a child and comes back.
- **Only the Mac runs it.** Pi sessions (`pi-desk`) and the Fly session machine (voice-pipeline
  `fly-desk/entrypoint.sh`) still start stdio copies. On the Pi a session's tool servers measure about
  350 MB (this one 145 MB of it), so shared servers there save that per extra session but cost it all
  the time, sessions or not; whether to move it is open.
- **The voice worker keeps its stdio copy**: it sets per-worker variables (`DATA_CALLER`, `DATA_TS_FILE`,
  `DATA_REQ_FILE`, `DATA_AGENT`) that change what the tools do, and a shared server cannot carry them.
- Install: `cp launchd/com.jaredgantt.data-mcp.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.jaredgantt.data-mcp.plist`.
  Tests: `test/mcpHttp.test.mjs`.

## Modules

`mcpServer.ts` and `http.ts` are transports; neither holds logic. The domain modules underneath are what
both call, which is why the MCP and the API can never disagree about what a write means.

| module | owns |
|---|---|
| `lists.ts` | lists and their items, including dated ones — see below |
| `nutrition.ts` | food logging, targets, staged meals, leftovers |
| `workouts.ts` | sessions, sets, the exercise catalog, volume |
| `health.ts` | profile, height, weight |
| `recipes.ts` | saved recipes — see below |
| `ingredients.ts` | the ingredient itself: validation, produce rules, rollup, scaling |
| `pantry.ts` | the products he buys for home, with label nutrition and last-bought date (not stock) (`get_pantry`, `set_pantry_item`, `remove_pantry_item`; table `pantry_items`) — see below |
| `reviews.ts` | as named |
| `surf.ts` | the forecast read (`get_surf`) and a surf alarm's conditions (`set_surf_alarm`, table `surf_alarms`). It only stores them: the hub decides and owns the alarm — status-hub `docs/ALARMS.md` |
| `location.ts` | where the user is and was (`get_location`): now = the freshest and the most precise recent fixes from the phone/watch history (`location_points`) and command fixes (`locations`); `at` or `from`/`to` = a timeline of stays and the fixes between them |
| `itemLocations.ts` | where his untracked things are kept (`set_item_location`, `get_item_locations`, `remove_item_location`; table `item_locations`): item → free-text location, one row per item, matched ignoring case only. `set_item_location` requires the `seen` token `get_item_locations` returns (a hash of the saved names), so a write is refused unless the caller has read every saved name — that read is what stops 'my passport' becoming a second entry beside 'passport'. Not his own position, which is `location.ts` |
| `places.ts` | names for positions from the Apple Maps Server API (address + the business there), cached in `place_names`; needs `MAPS_KEY_ID`, `MAPS_PRIVATE_KEY`, `MAPS_TEAM_ID` on every machine that runs the MCP |
| `desk.ts` | dispatching Claude sessions to a machine, and the follow-up pointer |
| `reports.ts` | the HTML write-ups a dispatched session publishes |
| `handoff.ts`, `handoffAgent.ts` | `request_handoff`: a session hands Jared the screen it is stuck on (`docs/HANDOFFS.md`) |
| `sessionTabs.ts` | `session_tab`: a session opens, updates and closes content tabs (an image, markdown, an HTML page) on its own view on his phone; `session_tabs` also holds the live Chrome tabs, claimed by status-hub `bin/chrome-live`. The design is status-hub `docs/SESSION-TABS.md` |
| `screenAgent.ts` | live screen shares on the Mac: answers a `screen_shares` row by starting `hands/bin/screenshare` (WebRTC, ScreenCaptureKit, hardware H.264, input as events); only a row the hub signed (`src/hubsig.ts`, 00314); status-hub `docs/SCREEN.md` |
| `images.ts` | `share_image`: an image put in the `shared-images` bucket and shown inline in a reply (the hub serves `/img/<name>`) |
| `bedroomTv.ts` | the bedroom TV (`bedroom_tv`, table `tv_commands`): inserts a command and awaits the TV's answer. The hub relays it to the TV's app; google-tv `docs/VOICE.md`. Also `played`, the play log (table `tv_plays`, written by the hub from the TV app; google-tv `docs/WATCHING.md` § The play log) |
| `switchbot.ts` | the front door (`front_door`): a SwitchBot Lock Ultra + Keypad Touch on a Hub Mini, through SwitchBot's cloud Open API v1.1 — status, lock, unlock, history. Runs on any machine; history is table `door_events`, written by the Bluetooth listener (`door/`) through `door_report()`. § The front door |
| `homepods.ts` | the two HomePods (`homepods`): play songs, an album or a playlist on either or both, grouped; pause, resume, skip, seek, volume, shuffle, repeat, group and ungroup. The HomePod streams the music itself. A home-network job (`home_requests` kind `homepods`, below) run by `homepods/homepods.py`. § The HomePods |
| `roomba.ts` | the Roomba i7+ (`roomba`): status, whole-house and room/zone cleans with per-clean passes and edge clean, the saved cleaning preferences, pause/resume/stop/dock/empty, over the robot's LOCAL MQTT (no iRobot cloud). A home-network job (`home_requests` kind `roomba`, below); home-map rooms and zones in table `roomba_rooms`. § The Roomba |
| `thermostat.ts` | the apartment's thermostat, a meross MTS300 on a heat pump with electric aux heat (`thermostat`): status, mode, setpoints, fan, over LOCAL Matter, with the meross cloud (`merossCloud.ts`) as the route when no machine at home answers. A home-network job (`home_requests` kind `thermostat`); `bin/thermostat` (`thermostatCli.ts`) and `bin/meross-login` (`merossLogin.ts`) are the shell side. § The thermostat |
| `feeder.ts` | the cat feeder (`feed_cats`, table `feeder_commands`): inserts a feed and awaits the Pi's `petlibro-collector` marking it done or failed. The feeder is LAN-only, so this relay is how a worker off the LAN (Fly) feeds; petlibro-mcp `CLAUDE.md` |
| `youtube.ts` | public YouTube (`youtube` search / video / related / channel), parsed from the JSON YouTube embeds in its pages; `transcript` from the player API asked as the Android app (the web player's caption URLs come back empty). YouTube bot-checks Fly's address, for every transcript and for some videos' details, so there `homeRequests.transcript` / `homeRequests.video` ask a machine at home (`home_requests` kinds `youtube_transcript`, `youtube_video`), and `comments` from the `next` endpoint the watch page scrolls with — neither needs a key |
| `youtubeApi.ts` | the owner's YouTube account through the YouTube Data API (OAuth): subscriptions, liked, playlists, and the writes — like, subscribe, make and add to playlists (§ YouTube) |
| `youtubeAccount.ts` | the owner's YouTube account where the API has nothing (`youtube` history / home / subscription_feed / watch_later), signed in with a browser's cookies: the Pi's automation browser, or the Mac's on-demand one; also the fallback for the API's reads |
| `ytParse.ts` | YouTube's renderer JSON, old and new shapes, flattened to rows; shared by the two above |
| `tvGuide.ts` | the bedroom TV's TV Guide (`tv_guide`, tables `tv_shelves` and `tv_shelf_items`): titled shelves of items, read by the TV through the hub's `/api/tv/guide`; google-tv `docs/GUIDE.md` |
| `catalog.ts` | what is streaming where (`catalog`), from JustWatch, with Android TV deep links |
| `musicQueueEdit.ts` | edits to the queue on the HomePods from the hub's music pane: jump to a song, remove one (a skip), favorite one. A home-network job (`home_requests` kind `music_queue`). § Editing the queue |
| `musicQueue.ts` | `play_music`: builds a queue by weighted draws (library, favorites, similarity from Last.fm or Apple, popularity, skips) and plays it on the HomePods; `musicLibrary.ts` keeps the library copy it reads, `lastfm.ts` the similarity. § The queue builder |
| `appleMusic.ts` | his Apple Music account (`apple_music`): library, playlists, recent plays, the HomePod play log, catalog search, artists' top songs and albums, recommendations, and adding songs, albums, favorites and playlists; needs the `APPLE_MUSIC_*` variables (§ Apple Music) |
| `homeRequests.ts` | reads only a machine at home can answer (table `home_requests`): any machine asks, the Pi answers, the Mac if the Pi does not |
| `tvHome.ts` | the bedroom TV's home-network end (the Pi, the Mac as fallback): power over Wake-on-LAN and adb, remote keys over adb, and a wake before `open` / `launch` / `input` |
| `timerLamp.ts` | a running timer shown on the floor lamp (table `timer_lamp`); `goveeLamp.ts` is the lamp itself, by sections, and `goveeLan.ts` the way to it over the home network. § Timers on the floor lamp |
| `realtime.ts` | `onInserts`, the reconnecting INSERT subscription the home jobs run on, with the fallback's deferred claim |
| `texts.ts` | his texts without the MacBook (`texts`, tables `texts` and `text_sends`). § Texts through Supabase |
| `helpers.ts` | ids, validation, and the clock — read it before using `now()` |
| `client.ts` | the Supabase client and where its key comes from |

`shopping_items` is the saved retailer catalogue: `retailer, item_id, name, default_qty,
last_verified`. Three MCP tools cover it — `get_shopping_items` (read it whole; it is small and has
no search), `build_walmart_cart_url` (ids + quantities -> one URL that fills the cart in a single
navigation), and `save_shopping_item`. Quantities ADD to the cart, so pass deltas. The catalogue
holds only items that have actually been bought: an item found by search and put in a cart is not
saved, so `build_walmart_cart_url` refuses it and the affiliate URL is built by hand.

Amazon has no cart URL — its documented `/gp/aws/cart/add.html` adds nothing — so an Amazon row saves
the search, not the session.

The cart URL takes ids, not names, because reading the list and choosing one is the step that picks
the right product; a name matcher has to reject "milk" as ambiguous against a milkshake cereal.

## Handoffs and driving a screen

`request_handoff` (a session asks Jared to do a step on a screen) and `drive_screen` (a session works a
screen itself) are documented in [`docs/HANDOFFS.md`](docs/HANDOFFS.md): the rules, what enforces each,
the targets, the agents and the Mac's grants.

## The home-network jobs

Some things only a machine on the home network can do: wake the bedroom TV (Wake-on-LAN, adb), read
the owner's YouTube account through a browser signed in as him, drive the Roomba, or set the thermostat. The voice worker usually runs on Fly,
which can do neither. So the caller writes a row (`tv_commands`, `home_requests`) and a machine at
home, subscribed to inserts, does the work and fills in the answer. Realtime both ways; nothing polls.

**The Pi answers; the Mac answers what the Pi does not.** Every row is claimed before it is acted on
(`claimed_by`, set by `onInserts` in `realtime.ts`). The Pi claims at once. The Mac's home agent
(`dist/homeAgent.js`) waits `HOME_DEFER_MS` (4 s) before claiming, so while the Pi is up it always finds
the row taken and does nothing; a row it does win means the Pi is down, and it reports that as an
error. The Mac answers only while it is awake.

**Image edits are the Mac's alone** (`home_requests` kind `image_edit`, `src/imageEdit.ts`; the page is status-hub
`docs/IMAGE-EDIT.md`). The image model is Codex's image tool on the ChatGPT plan the Mac's Codex is signed in to. The
Pi's Codex is signed in to a different ChatGPT account on the free plan, and there the tool does not exist (tried
2026-12-27: "the image generation tool isn't available in this session"). With the Mac asleep the hub withdraws the
row. To give it a second machine, sign Codex in to the Plus account on the Pi in the edit's own home
(`~/.local/share/image-edit/codex-home`), leaving `~/.codex` as it is, and take `image_edit` out of `MAC_ONLY`. Codex
runs in that home on the Mac too, with the login linked from `~/.codex`, and the home is emptied after every run. The
edits draw on the same plan allowance as non-local-frame's pictures and share nothing else with it: that repo's
count of images made on this Mac does not see them. When it is used up, or the Mac is away, the hub makes the edit
itself by OpenAI's API (status-hub `server/lib/imageapi.js`). The picture exists only in memory once
the home is emptied, so reading the parts and storing the edit are each tried three times (`src/images.ts` `withRetry`).

**The thermostat has a third answerer: the caller, through the meross cloud.** When a `thermostat` row
is still unclaimed 8 s after it was written (past the Mac's 4 s), `ask` claims it itself as
`<host>:cloud` and answers it through meross's broker (§ The thermostat), which works from any machine,
Fly included. Winning that claim means both the Pi and the Mac missed it, and it is reported.

**A row inserted while no channel is subscribed is still answered.** A channel only hears inserts made
after it subscribes, so a row written while the agent was starting or reconnecting is never pushed to it.
Each SUBSCRIBED reads the rows created in that gap (back to 30 s at most, `catchUpFrom`) that are still
unclaimed, and takes them through the same claim.

**A row nobody claims is reported.** Every row is claimed by whichever machine answers it, so one still
unclaimed after a minute means no machine heard it: the realtime channel went deaf, or every agent was
down. Each agent sweeps for those every 10 minutes (`sweepMissed` in `realtime.ts`), claims each as
`<host>:missed` so it is reported once, and reports it as an error. It never acts on them; a TV command
minutes late is worse than none.

**A claimed row with no answer is reported at both ends.** A claim is only half the job: the answering
process can die mid-request (`pull-repos` pulls new code and restarts the home agent, a crash), leaving the
row claimed with no `done_at`. The caller's `ask` reports its own timeout as an error and says who claimed
the row (`timeoutText`), so a restart reads as one rather than as no machine being there. Each answerer, at
start, closes the rows its host claimed in the last hour and never answered as failed, and reports each
(`closeOrphans`). `closeOrphans` covers `home_requests` only; for a `tv_commands` row the caller alone reports it
(`bedroomTv.ts` `unfinished`).

**A channel that hears nothing is recycled.** A realtime channel can report SUBSCRIBED and deliver
nothing, and a deaf Mac behind a healthy Pi leaves no unclaimed row to find. So each agent's sweep also
lists the rows inserted since its channel subscribed and compares them with the ids it actually received
(`sweepUnheard`); any it never got is reported as `channel deaf while SUBSCRIBED` and the channel is torn
down and rejoined. The known cause: when Supabase restarts its Realtime server every socket drops, and a channel that
rejoins while the new server is starting is answered SUBSCRIBED and then has its subscription deleted. So a channel
back after a drop is joined once more 60 s later (`RENEW_MS`). `realtime.subscription` holds what the server really has:
`bin/reconnect-realtime --look` lists it, and without `--look` makes every client of every kind reconnect.

- **Pi**: inside data-http, so it costs one realtime socket and no extra process; data-http measures
  about 75MB resident with it on, and about 160MB once the thermostat's Matter controller is up (it
  connects at start, § The thermostat). Switched on by `HOME_AGENT=1` in
  `/etc/systemd/system/data-http.service.d/home-agent.conf`.
- **Mac**: launchd `com.jaredgantt.home-agent`, from `launchd/com.jaredgantt.home-agent.plist`
  (copy it to `~/Library/LaunchAgents` and `launchctl bootstrap gui/$(id -u)` it). Log
  `~/Library/Logs/home-agent.log`; it reports to the ops responder as `mac/home-agent`.
  `pull-repos` restarts it after a data-layer rebuild.

Requests for the Music app (`kind` `music_app`, § Apple Music) are the exception: only the Mac has it,
so the Pi never claims them and the Mac's home agent answers them at once.

Every TV job works the same from the Mac (`bin/tv` reaches the TV over wireless adb from either
machine) except `sleep`, whose timer is a systemd unit: the Mac answers that one with an error.

YouTube on the Mac is a **dedicated Chrome profile**, `~/browser-profiles/youtube`, not his everyday
Chrome: that one's cookies are encrypted under the login keychain, and reading them means reaching
into every site he is signed in to. The profile was signed in to his Google account once by hand.
The agent starts it headless on demand (DevTools on `127.0.0.1:9225`, `--use-mock-keychain` so its
cookies never touch the keychain) and quits it after ten idle minutes. To sign in again, quit that
headless Chrome and open the profile with a window:

    open -na "Google Chrome" --args --user-data-dir="$HOME/browser-profiles/youtube" --use-mock-keychain \
      --remote-debugging-port=9225 --no-first-run https://accounts.google.com/

Only one Chrome can hold the profile at a time, so while that window is open the agent uses it rather
than starting its own.

## The HomePods

`homepods.ts` resolves what to play into Apple Music catalog song ids where the Apple Music tokens are
(an album or a playlist through `appleMusic.trackIds`), then hands the request to the machine at home,
which runs `homepods/homepods.py` once per request. The script speaks Apple's Media Remote protocol
through pyatv to every HomePod on the network: no pairing, no stored credentials.

**Nothing streams from the machine.** `play` sends the group's leading HomePod `SetPlaybackQueue` with a
`systemAppPlaybackQueueData` blob: a binary plist describing an `iTunesStoreTracklist` queue
(`PQty` 3, `PQst` the store ids, `PQip` play now, `PQts` shuffle), the format MediaRemote's
`MRSystemAppPlaybackQueueCreateExternalRepresentation` writes, aimed at the `com.apple.Music` player.
The HomePod fetches the songs from Apple Music itself, so playback survives the Mac sleeping or the
Pi restarting. Every command waits for the HomePod's own now-playing to show the outcome (one of the
songs playing, paused, the next track) and fails with what it shows instead.

**Grouping** is the leader's output devices (`set_output_devices`, by each HomePod's output device id).
A speaker playing along with another reports no group of its own, so commands for it go to the HomePod
whose group includes it. With no speakers named, the full-size HomePod leads: the leader fetches the
stream and relays it, and alphabetical order would give that to the mini.

**Every speaker is checked by its own now-playing.** The leader's group list keeps a speaker that has
stopped playing, so being listed proves nothing. A follower's own connection shows the leader's song
and `Playing` while it really plays along; `play`, and `group` while the leader is playing, wait for that on
every member, remove and re-add one that does not show it, and fail naming it if it still does not. A
speaker joining a group takes several seconds to pick up the stream, so describing it straight after
grouping reports it `NOT PLAYING` while it is still joining.

**A leader that will not start the queue hands the lead on.** A HomePod can stop taking new queues while
still obeying pause, next and resume: one wedged mid-song on a stalled stream answers every
`SetPlaybackQueue` as accepted and keeps its old song. So when the leader does not show one of the
queued songs playing within 15 s, `play` regroups the same speakers under the next one and sends the
queue there; the stuck speaker then plays along as a follower. The answer ends with a `LEADER STUCK:`
line, which `homepods.ts` logs as an error, so the stuck speaker is reported even though the music plays.
Only when every speaker refuses does `play` fail.

**The queue's answer can come late; the playing song decides.** A HomePod can answer `SetPlaybackQueue`
after pyatv's 5 s wait and still start the queue a couple of seconds later, so a missing answer is not a
failure: `start_queue` goes on to the 15 s check of what is playing like any other. When it plays, the
answer ends with a `SLOW ACK:` line, which `homepods.ts` counts as an occurrence (`console.warn`); when it
does not, the lead passes on as above. Failing on the missing answer instead reported a play that was
playing as failed and skipped grouping the other speaker and recording the play.

**`add` leaves a HomePod refusing new queues.** After an `InsertIntoPlaybackQueue`, the HomePod that
took it answers every later `SetPlaybackQueue` as accepted and goes on playing its old queue (or nothing),
until it is restarted (Home app, the HomePod's settings, Reset HomePod, Restart). `Stop` and
`PrepareForSetQueue` do not clear it. Seen three times on 2026-11-30, each time on the speaker that took
the insert. Also, the HomePod appends its own autoplay songs after a short queue, and an `end` insert
anchored on the last item lands after them and fails its check that the songs are last. `status` marks such a speaker
`NOT PLAYING although grouped`. Volume is per speaker (each speaker's own connection; a leader's volume
is its own speaker's, not the group's). pyatv's `output_devices` volumes are not readings: the leader's
own entry is always 0.0.

**Volume levels.** The rooms need different settings to sound even, so a volume asked for is a level
that each speaker scales by its ratio in `homepods/levels.json` (the Living Room 1.0, the Bathroom
1.5: level 40 is 40 and 60), capped at 100. The presets `low`, `medium` and `high` name levels there,
and `default` is the preset music starting from silence uses when no volume is asked for; music
already playing keeps its volume. `exact` sets a number on the named speakers unscaled, for tuning.
`play` sets the volumes before the queue starts, so the music does not start at the last level used and
then jump. Tuning the balance or a preset is an edit to `levels.json`, read on every request. A shuffled queue always starts on the same track on the HomePod, so
`homepods.py` draws the order itself and sets shuffle on as well.

**Adding to the queue playing** is `add` (`where` `next` or `end`): `InsertIntoPlaybackQueue` with the same
tracklist blob and `PQip` false, so nothing playing is interrupted. Insertion position 0 alone puts the songs
straight after the song playing (Apple's Play Next). `end` is position 0 anchored with
`insertAfterContentItemID` on the queue's last content item: position 1 is Apple's Play Later, which lands
after earlier Play Next songs but still ahead of the rest of the queue, and position 3, though the HomePod
lists it, is refused (status 106). The queue itself is read with a `PlaybackQueueRequest` (`read_queue`),
which the HomePod answers only when the message carries an identifier, and in pages of 25: a page past the
end comes back empty. The HomePod takes about 30 ms an item to build a page with metadata and over twice
that with artwork, so none is asked for (`artworkWidth`/`Height` 0); with artwork a 65-song queue took 4 to
8 s to read, past the old 5 s wait. A page gets 10 s (`READ_S`).
`add` answers once that read shows the songs where they were put; with nothing playing
or paused it answers `Nothing is queued to add to.` rather than failing, and the caller plays instead.
**An add can be retried safely.** Its first read goes unanswered sometimes, and nothing has been sent then,
so it is asked again. Songs that already sit where they were asked for (`already`) are not inserted again:
the answer starts `Already queued:`. A lost answer to the insert itself is judged by the queue, like a play
(`SLOW ACK:`). `musicQueueEdit.addedQueue` likewise leaves the play row alone when the songs are already
recorded there.
The songs are spliced into the queue's `music_plays` row (`musicQueueEdit.noteAdded`), so the music pane
and its edits see them; a queue the assistant did not start has no row and is left so.

**The play log.** Every `play` that starts writes one `music_plays` row (migration 00229): when, which
speakers, whether it was songs, an album or a playlist, and every queued song's id, name, artist and
album (looked up with `appleMusic.songInfo`). apple_music `played` reads it. It exists so a pick does not
repeat what was played for him lately; Apple's `recent` cannot serve that, because it is mostly Siri's
own repeats and has no times. A failed write is logged as an error and does not fail the play, since
the music is already on.

**How music is chosen** is `play_music` (`src/musicQueue.ts`, § The queue builder below). The
`homepods` description sends the model there whenever he asks for music without naming exactly what to
play.

**Addresses** are cached in `~/.cache/homepods.json`: probing known addresses takes about 0.1 s, a
multicast scan 3 s. A scan runs when the cache is empty, a cached speaker does not answer, or a speaker
is named that the cache does not know. The speakers the probe reached are kept whatever the scan finds,
because multicast does not cross a router that isolates its Wi-Fi clients: with one speaker
mid-reconnect, the request runs on the rest rather than failing with `no HomePod answered`. When none
answers, the known addresses are probed again after 2, 4 and 8 s before the request fails. A request takes about 2-5 s, most of it connecting.

**A request the Pi loses the speakers on goes to the Mac.** The Pi's Wi-Fi can lose both
speakers for half a minute while the Mac stays connected to them, so when the Pi answers
`no HomePod answered on the network`, or `TimeoutError` (a speaker answered the connect and then went
quiet mid-command) for any op but `add`, `next` and `previous` (which would act twice), the caller (`ask` in `homeRequests.ts`, `retryOnMac`) asks once
more with `on: 'mac'` in the args: the Pi leaves such a row alone and the Mac's home agent claims it at
once. A Mac that has not claimed it within 5 s (asleep or away) has it withdrawn, and the Pi's failure
stands. The Pi's failure is still reported as its error, because the Pi missed the speakers. A failure the Mac answered itself (its answers carry `machine: 'mac'`, as they do while the Pi is
down and the Mac is the only answerer) is never sent back to it: that would repeat a play that may
have half run. A bare timeout names the line in `homepods.py` that waited (`… at <function>:<line>`).

**Setup on each answering machine**: `homepods/setup.sh` makes `homepods/.venv` from
`requirements.txt`. The versions there are pinned because pyatv 0.17.0 with newer dependencies fails
every HomePod connection with `Failed to set up remote control channel`. Each run is a short-lived
Python process of about 50MB, nothing resident.

## The Roomba

`roomba.ts` opens a TLS MQTT connection to the robot for each request (port 8883, username and client
id = its BLID), reads the state it pushes on connect, publishes to `cmd`, then waits for the robot's own
`cleanMissionStatus` to show the effect: a command that is published but never takes effect is an
error, not a success. Nothing stays connected between requests.

`dock` during a running clean is acknowledged by the robot and ignored, so the tool sends `pause`
first, waits for the robot to report it paused (phase `stop`, cycle still `clean`), then sends `dock`
(the order Home Assistant's integration uses). Docked from a paused clean, the robot drives home on its
map with the clean mission still open (measured once: on the base 40 s after `dock`, recalled 80 s into
a whole-house clean). Never `stop` first: `stop` ends the mission, and a `dock` after it starts a
dock-only mission (cycle `dock`) in which the robot searches for the base rather than navigating to it,
racing around for minutes without getting there.

The robot accepts one local MQTT connection at a time and refuses a second (`ECONNREFUSED`), so
nothing may stay connected to it: a held connection locks every other request out.

Each machine that answers needs `ROOMBA_IP`, `ROOMBA_BLID` and `ROOMBA_PASSWORD` in its
`data-layer/.env`. The IP is DHCP; when it stops answering, the robot is found again by its UDP
discovery broadcast (`irobotmcs` to port 5678) and the error log says to update `ROOMBA_IP`.

The local password comes only from the iRobot cloud: on this firmware (lewis 22.x) the robot answers
the local password request with "cloud only", so the hold-HOME method that roombapy and dorita980
describe does nothing. `python3 roomba/fetch-cloud.py` signs in to the iRobot account, writes the BLID
and password to `.env`, and replaces `roomba_rooms` with the named rooms and Clean Zones on the HOME MAP,
`app_settings.roomba_map`. The iRobot app also keeps maps of earlier homes; they stay in the app and are
never saved, so nothing can be cleaned against them. Moving to a new map means changing that setting,
and the script refuses when the setting names a map the app no longer has. Its first run
prompts for the iRobot login and stores it in `.env` (`IROBOT_EMAIL`, `IROBOT_PASSWORD`); after that it
runs unattended. The tool's `rooms` reads the saved list; `update_rooms` re-runs the script. Only named
rooms and zones are kept. A zone's id is numbered apart from the rooms' (both start low), so the tool
names them `r<n>` and `z<n>`, and the robot is sent region type `rid` or `zid` accordingly.

Cleaning preferences (`settings` / `set`) are the robot's own reported state: `noAutoPasses` +
`twoPass` (passes: auto/1/2), `openOnly` (edge clean off), `carpetBoost` + `vacHigh` (power), `binPause`.
`set` publishes them to the `delta` topic and answers once the reported state shows them; a preference
the robot does not report is refused. `start` and `clean_rooms` take `passes` / `edge_clean` for one
clean, sent as `params` on the start command (and on each region of a room clean, the shape the app
uses for room-specific settings). The robot does not report per-clean params back, so unlike everything
else that effect cannot be confirmed from its state.
Its discovery host is `disc-prod.iot.irobotapi.com`; the older `disc-prod.irobotapi.com`
no longer resolves.

## The thermostat

`thermostat.ts` controls the MTS300 by two routes with one set of rules (`run`): LOCAL Matter from a
machine at home (`thermostat`), and the meross cloud from anywhere (`cloud`), which `homeRequests.ask`
uses when neither the Pi nor the Mac claims the row in 8 s (§ The home-network jobs). Order: the Pi,
then the Mac, then the cloud.

### Over Matter

Each machine that answers is its
own Matter administrator, a separate fabric with its keys in `MATTER_STORAGE` (default `~/data/matter`;
the Pi's is in the daily Pi backup). The device holds up to 6 administrators; `bin/thermostat fabrics`
lists them (the meross app holds two, the Pi and the Mac one each).

- **Pi**: data-http starts the controller when it starts (`homeRequests.start` → `warm()`), because
  starting the Matter stack takes about 7s; after that a request is about 150ms. A connect failure at
  start is reported, and the next request tries again.
- **Mac**: the home agent starts it on its first request, so a fallback answer waits those 7s. The Mac
  reaches the device over IPv4 only (IPv6 to it is unreachable from the Mac), and the library warns at
  each start that it cannot join the IPv6 mDNS group on `en0`; both are harmless.
- The library runs inside data-http and the home agent, so `runtime.signals`, `runtime.exitcode` and
  `runtime.unhandlederrors` are off. With its defaults it traps SIGTERM, closes itself and leaves the
  process running: systemd then SIGKILLs data-http after 90s, and requests in between fail with
  `Cannot read properties of undefined (reading 'peerAddress')`.
- Every write is read back. A setpoint counts as taken when it reads back as the same whole °F, because
  the device stores half degrees Celsius (76°F is kept as 24.5°C).
- `temp` means the setpoint of the mode it is in; in auto or off the caller must say `heat` or `cool`.
  Naming both closer than the dead band (1°C) is refused. When only one is named and it crosses the other,
  `plan` moves the other just clear of it and the answer says so: the device can refuse the write (seen with
  mode off, heat 74°F, cool set to 73°F).
- A refused write is reported with the device's status, the value written and the mode and setpoints before it.

To add an administrator (a replacement Pi, Apple Home), no meross app is needed: on a machine that is
already one, `bin/thermostat share` opens a 15-minute window and prints a manual and a QR pairing code;
on the new machine `bin/thermostat commission <code>`, or scan the QR in Apple Home. Do not run
`bin/thermostat` on the Pi while data-http is up except for `share` and `fabrics`: both processes use
the same storage.

### Through the meross cloud

The device keeps its own connection to meross's MQTT broker, so `merossCloud.ts` reaches it from
anywhere: TLS to the broker as an app client, publishing to `/appliance/<uuid>/subscribe` and reading the
reply on its own topic, in the device namespace `Appliance.Control.Thermostat.ModeC` (`fromModeC` maps it
to the same state the Matter route reads; codes from krahabb/meross_lan). A request takes about 1s; a
change with its read-back 2-5s, so a cloud answer arrives about 10-13s after the command.

- It needs four values, `MEROSS_USERID`, `MEROSS_KEY`, `MEROSS_MQTT_DOMAIN`, `MEROSS_THERMOSTAT_UUID`, in
  `.env` on the Mac and the Pi (`~/data-layer/.env`) and as secrets on Fly `jared-voice-worker` and
  `jared-desk-fly`. `bin/meross-login` signs in once (the meross app's email and password; the password
  is used for that sign-in only) and writes them to this checkout's `.env`; copy them from there. The key
  lasts until the meross password changes, which replaces it: sign in again and copy it everywhere.
- The header must be meross_lan's exactly (`triggerSrc: 'MerossClient'`, `timestampMs`, no `uuid`).
  With `triggerSrc: 'CloudControl'` and a `uuid` field the device answers GET and silently drops SET.
- The device drops a message now and then, nearly always the read sent in the second after a change.
  Every request is a read or an absolute value, so `request` resends it every 1.5s until one is
  answered (15s in all); a repeated SET sets the same thing twice.
- ModeC carries no setpoint limits, so the cloud route uses the device's Matter ones (`LIMITS`), and a
  `set` writes `work: 1` (manual), taking the thermostat off a meross schedule as its app does.

## Timers on the floor lamp

While a timer runs (`list_items.timer`; an `alarm` that is not a timer is not shown), the floor lamp shows it
(`src/timerLamp.ts`). Its eight sections are the time: all lit at the start, draining from section 8 to section 1, the one
running out dimming, the lit ones going green, yellow (half), red. At the moment it flashes red, once a second, until the hub
ends the timer or a Stop does (12 s at most), and then the lamp goes back to exactly how it was, off included.

- **Cancelled**: back at once. **Moved**: the time left out of the time from when it was set to its new moment.
- **Two timers**: the one that goes off first; then the other.
- **He changes the lamp during a timer** (off, or a colour, by any route): it is his. That timer is not shown again and the
  lamp is not put back (`timer_lamp.yielded`). The Pi and the Mac read the lamp before each change; Fly only hears what
  passes over MQTT. A change of brightness alone does not count.

**The Pi, then the Mac, then Fly.** The Pi (inside data-http) and the Mac (in the home agent, 5 s behind) send commands
straight to the lamp over the home network; Fly (its own process, 10 s behind) has no route into the house and goes through
Govee's MQTT, as the other two do when the lamp does not answer them directly, reported as an error. Each holds the
timers in memory from realtime on `list_items`, with a ten-minute backstop read that reports a deaf channel. One drives the
lamp, by the `timer_lamp` row (migration 00438): it takes the row, beats on it every 10 s while a timer runs, and
writes the lamp's earlier state (`before`) in it first. A holder silent for 25 s is replaced, and whoever finishes puts the
lamp back from `before`, so a deploy or a crash in the middle neither stops the timer's display for good nor leaves the lamp
lit. A fallback that steps in reports it as an error. With no timer running, nothing beats and no MQTT connection is open.

**The lamp** (`src/goveeLamp.ts`, an H6072). Over the home network (`src/goveeLan.ts`) it answers in about 70 ms, where an MQTT
answer takes about 2 s. That API never acknowledges a command and cannot read the sections, so each command is checked with a
reading of the lamp, and the sections are read over MQTT, before the first change and after the last. Over MQTT every command
is acknowledged and resent up to three times. The restore is read back and compared. Two things to know of
it: setting the brightness turns it on, so off goes last, once the brightness is confirmed; and the whole-lamp colour it
reports stays what it was while sections are painted, until anyone reads its status over MQTT, and is then the first section's. Its credentials are govee-mcp's (`GOVEE_IOT_JSON` on Fly, `~/.config/govee/iot.json` on the Pi and the
Mac). The section packets are in that file's header. The public Govee API can set sections too, unconfirmed and with a daily limit.

**When the lamp stops answering** the machine driving it says so as an error and lets go, and the next one tries. `before`
stays in the row until the lamp is really back, so it is put back whenever it answers again: each machine tries after 30 s,
then at doubling gaps up to 10 minutes. A lamp that by then no longer looks as a timer leaves it (off, white, a scene, or a
colour with blue in it) is left alone.

An MQTT answer can take two seconds. At most three changes wait for one at a time, and a countdown changes the lamp every 2 s at
most. On 2027-01-01, 26 s into a 46 s timer that changed it every second with resends stacking up, the lamp stopped answering
on MQTT, then ignored commands on the LAN, left the Wi-Fi, and came back by itself about four minutes after it stopped. The
pace is a precaution; that it was the cause is not shown (five minutes at that pace without the resends ran to the end).

Cases: `test/timerLamp.test.mjs`; finding the lamp in `govee_devices`, `test/goveeLamp.test.mjs`;
the home network route against a stand-in lamp, `test/goveeLan.test.mjs`.

## JaredBot switch

`app_settings.jaredbot_enabled` is JaredBot's on/off switch (the hub's Settings and the voice
`set_jaredbot` tool write it). Off means the `com.jaredgantt.jaredbot` launchd job is not running, so
nothing reads chat.db. The Mac's home agent enforces it (`src/jaredbotSwitch.ts`, Mac only). It watches
that row over realtime, starts the job when the switch turns on and stops it when the switch turns off,
and re-applies the switch every 10 minutes as the backstop. JaredBot's own repo README covers what
the bot does on either side of a switch.

## There is no reminders table, and no notes table

A reminder is a list item with a `due` date. Any item on any list, dated, fires and badges
identically; nothing distinguishes a "reminder" from a dated grocery item, and there is no tool
named for one — `add_to_list` with a `due` is how you create one.

**`list_items.alarm` is the one exception to "dated items are all alike."** A dated item notifies; a
dated item with `alarm` RINGS — on the TV and on any open hub page, on a loop from its moment until
someone stops it (status-hub's `docs/ALARMS.md` has the mechanism). It is false by default and nothing
infers it — not priority, not wording — because a soup timer should wake the room and an errand at 2am
should not.

`add_to_list` takes `alarm`, `set_alarm` turns it on or off afterwards, and every list line prints
`[alarm]` so a reader can tell which dated items will ring. Both tool descriptions refuse to infer
it, the same way `priority` does and for a sharper reason: a wrong guess here wakes a room, and
nothing on any surface says a guess was made. The hub's `POST /api/todos/alarm` is the same switch
from the other side.

### A reminder can wait on a place instead of a time

"Remind me to get eggs when I leave the old house" is a list item with **no `due`** and a place on it:
`place_event` (`arrive` / `leave`), `place_lat`/`place_lon`, `place_radius_m` (150 unless given) and
`place_label` (00233). `add_to_list` takes `place` (an address or business name, `here`, or `lat,lon`) with
`place_event`; `lists.resolvePlace` looks the place up through Apple Maps `/search` near his newest fix and
the answer names the address it matched.

Nothing in data-layer fires it. The `place_reminders` trigger on `location_points` (status-hub
`docs/LOCATION.md`) checks each pending one as every point lands and, when the condition is met, sets the
item's `due` (and `scheduled_at`) to that moment and stamps `place_fired_at`. From then on it is an ordinary
dated item: the hub's due scheduler sees the change within a second and pushes it.

- **arrive** fires on the first point inside the circle whose accuracy is no wider than the circle.
- **leave** fires on the phone's iOS `depart` visit row at the place, or on a point clearly outside (its
  error bar clear of the circle) after one inside (`place_armed_at`). A leave needs the inside point first,
  or every point from elsewhere would fire it.

The phone sends points on iOS visits and on roughly 500 m of movement (LOCATION.md), so a leave fires
within a few hundred metres to a kilometre of driving away, and a stop too short for iOS to call a visit
arms only if a point landed inside the circle during it: the drive in usually leaves one, and opening the
hub app or the watch app there always does. `get_due` lists the pending ones under "Waiting on a place";
every list line prints the condition. Tests: `test/db/place-reminders.test.mjs`.

## Pins are a set, released only by hand

`desk_pins` holds one row per pinned CONVERSATION (`claude_session_id`, else the row id) with when it
was pinned, so a pin survives eviction, resume and a move between machines. Any number can be pinned
(`pin_session`). `desk_sessions_state()` numbers pinned sessions first, most recently pinned on top,
which is the order every surface lists them in, and the most recently pinned one is the SHOWN session
(`focus`: the wall's reply column and footer); with nothing pinned it is the most recently active running
session. Only `unpin_session` or closing the session by hand (`end_session`) removes a pin — dispatching
work never does, since sessions are started for every small reason.

`follow_up` has no default target: it always names its session, because the orchestrator holds the
conversation and a guess at "the focused one" puts words in the wrong session.

A `follow_up` whose words mostly repeat a prompt that conversation was sent in the last 30 minutes, by any
route (`repeatShare` ≥ 0.5: the share of the shorter text's three-word runs found in the other, compared
without the orchestrator's `Context from the orchestrator:` paragraph, whose wording two different
commands share), is
still sent, logged as the error `[desk] follow_up for <s-id> repeats words it was sent at HH:MM`, and
answered with that time so the orchestrator tells him. The usual cause is one speech arriving twice: a
stray Mac recording hears words he also said into the phone. Only the MCP tool checks; handoff notices
and dead-letter retries repeat by design and call `followUp` without it.

A follow-up command that carries his words has `payload.via`, how they were captured (`session` for another session's message; his own words move an incident session onto his list, status-hub `docs/SESSIONS.md` § 11): the tool writes
`{how: 'orchestrator', request}` (the voice_requests row it was answering, whose `source` names the
device), and the hub's phone route `{how: 'typed'|'dictated', device}`. Read it there before saying how a
message arrived.

## A dispatch goes to the next machine, never into a wait

Every desk command (`desk.ts`) goes to a machine that can take it NOW, in `failoverOrder`: the machine
asked for (or the session's own), the other home machine, then Fly, woken through `/wake`. A machine is
passed over when it is not beating or not signed in, when it refuses the command, and when it has not
claimed it within `CONFIRM_MS`. A silent machine's command is taken back first (`cancelPending`: an
update that only matches `status=pending`), so it cannot also run there; one that claimed it in that
moment keeps it, and the tool says it is running but unconfirmed. A `handed to the Mac|the Pi|Fly as
<id>` verdict is followed to that command. Only when Fly fails too is the work dead-lettered, with a
`console.error`.

**Fly by name** (`start_session` with `machine: 'fly'`): the session starts on the Fly machine first, with
the Pi and then the Mac behind it. Fly is never the default, and every other order still ends with it.
A named request is passed to the Pi, with the reason, once Fly already runs `FLY_NAMED_MAX` (4)
sessions: the machine has 4 GB, and a session with its own tool servers is 600-770 MB. Work that falls
over to Fly is never counted out. A dead letter retried later starts from the Pi.

**The rented Mac** (`machine: 'rented'`, voice-pipeline `rented-desk/`) is outside that order: a session goes there only
when it is named, for non-local-frame, while `app_settings.rented_desk` is `on` (`rentedRefuses`, `rentedVerdict`); anything
else goes on to the Pi with the reason. Its sessions do not move to or from it, and `read_session` marks every line of their
replies, since that Mac's hosting company could have written them. The database refuses the same things (migration 00403).

A session whose machine is not answering moves rather than waits: `follow_up`, `resume_session` and
`transfer_session` resume its mirrored conversation elsewhere (`resumeMirrored`), which first claims the
source row as `transferred` — the same atomic write the responder's evacuate makes, so only one mover
resumes a conversation — and puts the row back if no machine takes it. A session that cannot move (Codex,
or nothing mirrored) gets its words started as a new session in its repo. `end_session` for a machine
that is not there closes the row itself, parked when it has a transcript.

## A list is addressed by its ID

`lists.id` is the key ('l_grocery'), and `list_items.list_id` is the reference. The name is a label:
editable, and not what anything points at. Renaming a list moves no rows.

That exists to make a wrong list REJECTABLE. If a name were the key, "a name not in the table" would
be the only way to say "start a new list", so a typo (`groceries` against `grocery`) would silently
fork a list. Two verbs keep the two requests apart:

| | |
|---|---|
| `add_to_list` | takes a `list_id` that must ALREADY exist. `requireList` throws otherwise, naming every valid id. |
| `create_list` | the only thing that mints a list, and the only place a name is chosen. |

With creation out of the way, `list_id` has a closed set, so `tools/list` ships it as an **`enum`**
(`listRoster` / `listIdProp` in `mcpServer.ts`). A validating client rejects a bad value before the call is
sent; `requireList` rejects it again server-side, because not every client validates.

The ids are readable on purpose. They go in an enum a model picks from, and an opaque key would make
that choice unverifiable — it could not tell which id was the grocery list without another call. They
are still ids: minted once from the name, never recomputed.

Two consequences worth knowing:

- **The schema is built once per session**, so creating, moving or deleting a list makes it stale. All
  three send `notifications/tools/list_changed`, and the server advertises `tools.listChanged`.
- **`list_items.list_name` is DERIVED**, filled by the `list_items_resolve_list` trigger from
  `list_id` — the same arrangement as `sets.exercise` and `exercise_id`. Read it, never write it. It
  is still there because the hub draws it on every list surface.

The database enforces this independently of any caller: that trigger resolves a name-only write to an
id and RAISES when it cannot, so a fork is not reachable even by writing to PostgREST directly.

## Lists inside lists

`lists.parent_id` (00184) nests a list inside another; null is top level. Only LISTS nest: an item
belongs to exactly one list by `list_id`, so scoring, the due view and the calendar never see the tree.

- `create_list` takes an optional `parent_id`; `move_list` re-parents an existing list (omit
  `parent_id` for the top level). The roster in every list tool's description names each list's
  parents, and `get_lists` prints lists in tree order with the full path in each header
  (`listTree` / `listPath` in `lists.ts`).
- A cycle is refused by the `lists_no_cycle` trigger, so it cannot be written by any route.
- `delete_list` keeps the sublists and moves them up to the deleted list's own parent. The FK is
  `on delete restrict`, so a delete that skips that step fails rather than taking the sublists with it.

A note is a list item with a BODY: an undated row on the `notes` list, its short name in `title` and
its full text in `text` (migration 00092). It has no tools of its own. `get_lists` prints an
item's `text` indented under the label whenever the two differ, so reading a note back is just
reading the list — and any other item carrying a body, like an Amazon row with a part number, shows it
the same way.

`edit_item` changes an item's `title` and `text` in place, so a note is edited rather than removed
and re-added — which would lose the row's id and creation time and, for a dated item, its series,
completion and score. It edits one row: a series occurrence is changed alone.

An item can hold audio (migration 00186): `list_items.recordings` is an array of `{path, type, dur, at,
request_id, start_s}`, the files in the private `list-audio` bucket, kept as long as the item.
`save_recording` (`src/recordings.ts`) keeps the audio of the voice command being answered: it reads
the in-flight request id from the file `DATA_REQ_FILE` names (written by the voice worker per command,
a file for the same reason as `DATA_TS_FILE`) and asks the hub's `/api/list-recordings` to do the work,
so it needs `HUB_TOKEN` (and optionally `HUB_URL`) in its environment. The hub cuts the clip at the end
of the start marker the model names (`after`, usually "starting now") using Whisper word timings,
because only the hub has the Groq key and ffmpeg. A marker not found answers the timed words, and the
model calls again with `start_s`. Only phone and watch commands keep a clip, so only they can be saved.

Taking one off is reversible (migration 00228). `remove_recording` moves the entry from `recordings`
to `removed_recordings`, stamped `removed_at`, and leaves its object in the bucket; `restore_recording`
puts it back in its place by `at`. The hub's hourly purge (status-hub `lib/listaudio.js`) deletes the
object and then the entry seven days after removal, and deletes the audio of an item it hard-deletes.
A recording is named by the first 8 characters of its object's file name (`recordingId`). `get_lists`
prints each one under its item with that id, when it was saved, its length and a markdown link to
`/api/list-recordings/<path>`, which the hub's reply renderer draws as an inline player; that link is
how the orchestrator hands him a recording.

Recurrence is materialised rather than stored (migration 00085). `repeat_every` on `add_to_list` is
an instruction executed once: it writes one dated row per occurrence out to `repeat_until`, all
sharing a `series_id`. There is no repeating item — checking one off leaves the rest alone, and a
skipped week is seven separate misses. `remove_from_list` with `series` clears what is left of one.

COMPLETING a dated item is the scoring event, and deleting one is not. `complete_item` stamps
`completed_at` and the row stays as a record of something that happened; `remove_from_list` takes it
away and is worth nothing in either direction. The hub reads `completed_at` off the row to draw the
gold band on its health bar: on time earns, late earns less and eventually costs, and anything left
sitting overdue drains for as long as it sits. Nothing mediates that: the completed row is its own
record.

Because the completion TIME is the whole input to it, `complete_item` takes `at` for one being
reported after the fact — "I finished that at 10:15", or a 10am thing finished a quarter of an hour
in. Leaving it out stamps `now()`, which is what nearly every completion is. It takes a bare local
wall-clock reading, refuses one carrying a zone, and refuses one in the future, which the band's
replay would skip and so silently score at nothing. `lists.checkCompletedAt` decides that.

## The pantry: his own products, at home only

`pantry_items` is one row per product he buys for home: `names` (what he calls it, "yum yum sauce"), the brand
`product`, and the label's nutrition per serving (`serving_amount serving_unit`, `serving_g` when the label
prints a weight). A food-writing tool (log, stage, both edits, `save_recipe`) takes an ingredient as
`pantry_id` + amount + unit, and `applyPantry` replaces it with the label macros scaled to that portion:
the label's own unit, any volume to a volume label, any weight to a weight label or through `serving_g`,
or `serving`. Units that cannot be related are refused rather than given an invented density. Each
`get_pantry` line states the units its item accepts (`amounts in: …`, from `acceptedUnits`, which the
refusal also quotes), so a liquid he weighs in grams against a volume-only label (milk) is converted by
the model before its first call instead of after a refusal.

The brands apply only AT HOME. `get_pantry` answers with whether he was home at the moment he ate (`at`,
else now): the last location fix at or before it (`location.fixAt`), home within `HOME_RADIUS_M` of the
`app_settings.home_location` row ("lat,lon", set directly and never committed, since this repo is public;
change it when he moves). Away, its text tells the model to log a generic estimate unless he named the
brand. No fix at all counts as home, and the reply says the brand was assumed. Every food tool's
description leads with `PANTRY_NOTE` (mcpServer.ts), which is what makes the logger call `get_pantry` at all.

Rows are added at CART time by the Walmart/Amazon sessions (the `shopping` skill), since checkout is done
by hand. There is one row per KIND of food, named generically ("bagels", not "everything bagels"), so he
never has to say which variety; a different variety or brand is a switch. A switch is `set_pantry_item` with `replaces`, which retires the old row (`retired_at`,
`replaced_by`) instead of editing it. Every write answers `PANTRY CHANGED — tell Jared…`, so the change
reaches him in that session's reply.

**A row is not stock.** Nothing marks a product used up, so `get_pantry` says that being listed does not
mean he has it, and every row prints its dates: last bought (`last_bought`, or "no purchase on record"),
listed (`added_at`) and last edited. A Walmart delivery dates its rows by itself (below). Anything from Amazon stays undated or keeps
its older date, since nothing here sees an Amazon checkout: `set_pantry_item` takes `last_bought` for those, from a product page, an
order page or his word.
The food log is no evidence of stock either: "my usual" copies the last entry, ingredients he has run out of included.

### What a Walmart order delivered

`src/walmartOrder.ts`. Walmart's "Delivered" mail names one item, so gmail-watcher hands it over only as the signal to look
(`POST /data/walmart/delivered`, or `walmartOrder.delivered` directly on the Mac). That asks for a `home_requests` row, kind
`walmart_order`, and the Pi answers it: it opens `walmart.com/orders/<number without the dash>` in a tab of its own in the automation
browser (CDP :9223, signed in to Walmart), reads the order out of the page's `__NEXT_DATA__` and closes the tab, about 7 seconds.

- **What counts as bought**: in a delivery whose status is `DELIVERED`, the items of the `REGULAR` and `WEIGHT_ADJUSTED` categories, and for
  `SUBSTITUTED` only each substitution's `fulfilledItems` (the substitution itself is the product that did not come). `UNAVAILABLE` and
  `CANCELED` count for nothing; a category with any other name is left out and reported. Nothing is dated at checkout, because what
  was ordered is not what arrives.
- **Where it goes**: `walmart_order_items` holds every item; listed products (same `retailer` + `item_id`) get the order's date as
  `last_bought`, never moved back. `get_pantry` ends with what came in the last 45 days that no listed row stands for (another
  package size, a substitute, a food nobody listed). It never adds or switches a row: which kind of food a product is, and what he calls it, is a
  judgement, and a product he took off the list on purpose can be in any order.
- **When it fails** (signed out, a human check, a changed page) the error names the page it was shown. The order keeps an empty
  `page_read_at` and is read, and reported as late, when data-http next starts or after the next order's read; so is an order five days old whose
  "Delivered" mail never came. After fixing the cause, read one by hand on the Pi:
  `cd ~/data-layer && node -e "import('./dist/walmartOrder.js').then(m => m.receive('2000159-13500967')).then(console.log)"`.
- **Only the Pi can read the page**, since no scripted browser on the Mac or Fly is signed in to Walmart. With the Pi down the row is reported as never
  claimed and the order waits for the Pi.

## A recipe ingredient is a nutrition ingredient

The same record, validated by the same code in `ingredients.ts`: `food`/`amount`/`unit`, its own
macros, its own produce classification. That is not tidiness — logging a recipe EXPANDS into those
rows scaled by servings, so anything a recipe ingredient cannot carry is something a meal loses the
moment it is eaten from a recipe rather than typed out.

So the totals on `recipes` (and on `nutrition_entries`) are a **cached rollup, never an input**. A
save re-derives them from the ingredients; nothing else may set them. A caller that sends recipe-level
macros is describing a recipe that cannot be logged correctly.

`log_recipe` is the only tool that logs one, and it takes just a name and a serving count. It is
separate from `log_nutrition` so that the voice router can allow it on the fast path — see
`voice-pipeline/docs/ROUTING.md`. `save_recipe` also accepts `from_entry`, which builds the recipe
from a meal already in the log.

A recipe is used only when the user explicitly calls it one ("my oatmeal recipe"). A meal described
by a past log ("same as yesterday") is copied from that entry, never from a recipe that shares its name:
the recipe can differ from what was actually eaten, and each "same as yesterday" then copies the error forward.

## Place names

`get_location` names positions through the Apple Maps Server API (`src/places.ts`), reachable from all three
machines over plain HTTPS. Each needs three variables in the environment the MCP runs in:

| variable | value |
|---|---|
| `MAPS_TEAM_ID` | `XMH4AVFC78` |
| `MAPS_KEY_ID` | `2K8C7JS7ZS`, the "Location Maps" key in the developer account (Keys), tied to Maps ID `maps.com.jaredgantt.location` |
| `MAPS_PRIVATE_KEY` | that key's `.p8` on one line, newlines written as `\n`, **unquoted** (the `.env` loader keeps quotes literally, and a quoted PEM fails to parse) |

They live in `.env` on the Mac and the Pi and as Fly secrets on `jared-voice-worker`. The `.p8` itself is in
`~/.appstoreconnect/private_keys/` on the Mac; Apple lets it be downloaded only once. Without the variables,
answers carry coordinates only and `[places]` logs an error.

Lookups are cached by position (4 decimal places, about 11 m) in `place_names` for every machine. A cached
miss is permanent, so after changing how `lookUp` works, delete the table's rows to re-ask Apple.

## Texts through Supabase

The `texts` tool reads and sends his iMessages while the MacBook is asleep or away. The rented Mac, always on and
signed in to his Messages, runs messages-mcp's `texts.py` (its README § Texts through Supabase), which copies every
message it receives into `texts` and sends what is added to `text_sends` (migration 00402). On that Mac the messages
themselves are deleted once stored, so `texts` is where they are read.

- **What is there**: the iMessages that Mac received, from 2026-12-26 on, his own sent ones included. No SMS (the
  iPhone relays those to the MacBook only), nothing older, and an attachment's type and name but not the file. So a
  text that is not there may still have come: the `messages` MCP on the MacBook has the full history.
- **A send** is one row, heard over realtime, claimed in one write and sent once. `send` waits for the row's end. One
  nobody claimed in 60 s is withdrawn, and the rented Mac does not send a row older than two minutes, so a text never
  goes out after the caller was told it did not. `unconfirmed` means it may have gone.
- **Only one address per send**, never a group: chatdb refuses some conversations for good, and only the Mac's own
  history can say which group is which.

## YouTube

`youtube` reaches his account two ways. The Data API (`youtubeApi.ts`) answers `subscriptions`, `liked`,
`playlists` and `playlist`, and does every write (`like`, `unlike`, `subscribe`, `unsubscribe`,
`create_playlist`, `add_to_playlist`). Watch history, home recommendations, the subscription feed and
Watch Later are not in the API at all, so those are read through a signed-in browser
(`youtubeAccount.ts`, a `home_requests` job). An API read that fails falls back to the browser and is
reported, since it means the grant is broken on that machine.

The grant is an OAuth refresh token on the gmail-mcp OAuth client (Google Cloud project
`status-hub-507320`, YouTube Data API enabled, published to production so the token does not lapse
after 7 days). `node bin/youtube-authorize.mjs` mints one: it prints a consent URL, catches the
redirect on loopback and writes `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`
to `.env`. Those three live in `.env` on the Mac and as Fly secrets on `jared-voice-worker`; the Pi's
`.env` needs them copied in once it is back on the network. Quota is 10,000 units a day; a read costs 1,
a write 50.

`comments` does not use the Data API: `commentThreads` needs the `youtube.force-ssl` scope, which this
grant does not have, so it reads the watch page's own `next` endpoint (`youtube.ts`) with no grant at all.

## Apple Music

`apple_music` (`src/appleMusic.ts`) reads and adds to his Apple Music library through the Apple Music API.
The API refuses (401) every delete, removal from a playlist and rename in a library; the one removal it
allows is a rating, so `unfavorite` works there. The rest of the removals go through the Mac's Music app
(below). It cannot play anything; playback is the `homepods` tool (§ The HomePods).

Besides the library, it reads three catalog views: `artist` (an artist's songs in Apple's popularity
order, full albums and Apple's similar artists, `/v1/catalog/{sf}/artists/{id}/view/…`), `album` (an
album's tracks) and `for_you` (`/v1/me/recommendations`).

## The HomePod listener

`homepods/listener.py` keeps a connection open to every HomePod and records what the speakers push:
each song that plays on a group's leading HomePod into `music_listens` (whoever started it: Siri, the
assistant, his phone), each volume change into `music_volume_changes`, and each skip into `music_skips`
through `music_skip()` (migration 00232), which the queue builder weighs. Nothing polls the speakers.

- **A listen ends** when another song begins (`next`), when the assistant has just put a new queue on
  (`replaced`: a `music_plays` row from the last 20 s), when it pauses or goes idle (`stopped`), or when it
  was moved past because it had been removed from the queue (`removed`, § Editing the queue).
- **A skip** is `next` with more than 10 s of the song left. Time paused does not count as heard. The
  rules are `Tracker` and `skipped`, tested by `homepods/test_listener.py`
  (`homepods/.venv/bin/python -m unittest homepods/test_listener.py`; CI has no pyatv, so run it by hand).
- **One row per song**: a song with an open row (from before a restart, or recorded by a speaker that
  was briefly on its own while its group's leader was unreachable) is continued, not opened again, and a
  speaker that rejoins a group drops its own record of the song to the leader.
- **pyatv holds listeners weakly**: a listener object nothing else references is collected and no event
  ever arrives, with no error. `Listener.listeners` keeps them alive.
- **Where it runs**: the Pi's `homepod-listener.service` (unit file in `homepods/`) is the primary and
  beats `worker_presence` 'homepod-listener-pi' every 60 s. The Mac's `com.jaredgantt.homepod-listener`
  (plist in `launchd/`) runs `--fallback`: connected the whole time, writing only while that beat is older
  than 3 minutes, and logging an error each time it does. Both beat the responder as `homepod-listener`.
- **Cost on the Pi**: 78 MB resident, no CPU at idle (the speakers push).
- **A lost connection** reconnects after 5 s, doubling to 5 minutes (`Outage`). A HomePod (the mini
  especially) can drop off Wi-Fi for a minute; each failed attempt meanwhile is the occurrence
  `connecting to the HomePods failed, retrying`, and only an attempt still failing at the 5-minute wait
  is the error `connecting to the HomePods keeps failing`, once per outage. Discovery probes the cached
  addresses (`~/.cache/homepods.json`) and falls back to a multicast scan only when one is missing.
  A scan's finds are merged into that cache, never written over it: a speaker that missed one scan stays
  known, so later probes keep looking for it. A connect that reaches only some of the known speakers
  listens to those and looks for the rest on the same backoff (`listening without <name>` is the occurrence, an
  error once it is still missing at the 5-minute wait). The speakers that answered keep their connections
  meanwhile: every speaker is connected again only once a missing one answers or a connection is lost. That includes a speaker that answers the probe and
  then fails pyatv's connect (`Failed to set up remote control channel`, a mini on a lossy Wi-Fi link):
  the listener opens with `Speakers.open(partial=True)`, so only every speaker failing is a failed
  connect. Commands still open strictly and need every speaker.
  A connection can also come up without the protocol that lists a speaker's outputs (pyatv `NotSupportedError:
  output_devices is not supported` from `leader_of`), and stays that way until it is made again: the listener
  counts it as the occurrence `a HomePod connection cannot list its outputs (…); reconnecting` and reconnects.
  A probe of a speaker that is off Wi-Fi makes pyatv "knock" on its ports to wake it; on `Host is down`
  pyatv abandons the knock in a task nothing awaits, which asyncio would log as the error `Task exception
  was never retrieved`. The listener's loop handler (`loop_exception`) counts that one case as the
  occurrence `a HomePod did not answer the wake-up knock: …`; any other unretrieved task stays an error.
- **The Mac away from home** (`Away`): a failed connect on the fallback, while none of the machine's networks
  contains a known speaker's address, is the one occurrence `away from the HomePods' network; still trying
  every 300 s` per departure, not a failed connect. It keeps trying every 5 minutes, which is how it finds the
  speakers on its return, and its beat says `away: true`. Another network that happens to use the home subnet
  reads as home and counts as failures. The Pi never moves, so it is never away.
- **The Pi loses its path to the HomePods for about a minute every ~20 minutes**, in episodes of several
  hours with quiet days between (`lost the connection to <name>: no response to POST /feedback`, one or
  both speakers). It is the home network, not the speakers or the listener: in that minute the Pi cannot
  ping either speaker while it stays on the same access point and the router answers, and the Mac pings
  both and keeps its own listener's connections the whole time. A reconnect that lands inside the minute
  fails once (`connecting to the HomePods failed, retrying`) and the next heals it. Both are occurrences
  with watches sized for an episode; a rate well above it is a real change. The Mac fallback does not
  cover the gap (it takes over only on a 3-minute-stale beat), so a song change inside it is pieced
  together from the state the speakers push on reconnect. A drop worded
  `no response to CSeq N (/feedback)` is often preceded by pyatv's `Got response without having a request`
  when the speaker's answer arrives after the timeout; `LateReply` rewrites that line to `a HomePod
  answered a request that had already timed out (…)`, because the raw one carries the response's Date
  header and fingerprints differently every day.

## Editing the queue

The hub's music pane (status-hub `routes/music.js`, `cards/music.js`) shows the queue and edits it through
`home_requests` kind `music_queue` (`src/musicQueueEdit.ts`), answered on the Pi, the Mac as fallback.

- **The queue** is the newest `music_plays` row. Where it has got to (`position`) is the newest
  `music_listens` row since that play began (less a minute: the first song starts before the play is
  logged) whose song is in it. Every op carries the play id, the index and the song id the pane showed, and
  is refused when they no longer match, since the pane can be a song behind.
- **`jump`** puts that song and everything after it on as a new play, minus removed songs. The play row is
  written BEFORE the HomePods are told, so the listener sees the song it cut off end as `replaced`, not as
  a skip; a failed play deletes it again. The songs passed over are not penalised.
- **`remove`** counts a skip (`music_skip`) at once and adds the song to `music_plays.removed`. The HomePod
  queue cannot drop a song without restarting the one playing, so the listener moves past a removed song
  when it begins (`removal_applies`): about a second of it is heard, and that listen ends `removed`, which
  is not counted again. Removing the song that is playing is a `next`, which the listener counts as the skip.
- **`favorite`** is apple_music `favorite` / `unfavorite` (`on` false), which also writes the library copy.

## The queue builder

`play_music` (`src/musicQueue.ts`) turns the shape of a request (`mode`: song, artist, artist_similar,
library, discover, mix, random) into a queue by weighted random draws made in code, then plays it through
`homepods`. The design and the decisions behind each weight are `docs/MUSIC-PICKING.md`; the numbers are
one row, `music_settings` (migration 00230), read on every build, so tuning is an update to that row.
The whole queue is drawn before it is played (a 50-song draw takes up to about 20 s). Starting one song
and inserting the rest behind it would be faster, but after any `add` (`InsertIntoPlaybackQueue`) the
HomePod accepts every later `SetPlaybackQueue` and starts none of them until it is restarted (§ The
HomePods). With `add` (`next` or `end`) the songs go into the queue already playing through homepods `add`: 15 unless `length` says otherwise, drawn without any song still to come in it (`exclude` in `assemble`), and played as a new queue when nothing is queued.
A starting volume (`level` or `value`) goes into that play, which sets it before the queue starts (§ The
HomePods, Volume levels); with an `add` to music already playing it is set before the songs are added.

What it reads, all in Supabase:

| table | what | filled by |
|---|---|---|
| `music_library` | his library, one row per song with a catalog id; genres and media kind are retained so spoken-word items can be excluded; `favorite` = in Favorite Songs | three ways, below |
| `music_sync_state` | when the copy was last brought current (whole re-read, recently-added check, Favorite Songs' modified date) | `musicLibrary` |
| `music_artists` | per artist: Apple's popularity order (`ranking`) and similar artists (`similar_artists`, Last.fm's or Apple's), each refetched after 30 days | on demand; `musicQueue.warm()` fetches every library artist's order up front |
| `music_skips` | skips per song, the only penalty | the HomePod listener (§ The HomePod listener) |

The library copy is kept current three ways (`src/musicLibrary.ts`):

- **The assistant's own changes**: apple_music `add`, `favorite` and `unfavorite` write the copy as they
  happen.
- **His own changes, before every build**: `refresh` asks Apple for the recently-added albums and Favorite
  Songs' `lastModifiedDate` (two calls, ~1 s, run alongside reading the copy) and copies only what is new.
  Neither call can stop a build: a half that fails (recently-added answers HTTP 500 at times) is reported
  as an error and the other half still lands, and if the whole refresh throws the queue is built from the
  copy as it stands. A build waits at most 6 s for it. Favorite Songs' id is remembered per process, and Apple can change it (the old id
  then answers 404), so a failed read of the remembered id looks the playlist up by name again.
- **Removals, weekly**: Apple has no change feed and the quick check cannot see a removal, so
  `bin/music-library-sync.mjs` re-reads everything. The Pi's crontab runs it Sundays at 04:30
  (`music-library-sync.mjs pi`); the Mac's `com.jaredgantt.music-library-sync` (plist in `launchd/`) runs
  Sundays at 10:00 with `--fallback`, which does nothing when a sync ran in the last 6.5 days and
  otherwise runs it and reports that the Pi missed it. Both under `ops-job`.

A live recording (by title or album) is drawn from the catalog only when a song of that title by that
artist is in his eligible music library (`keepVersion`).

Apple Music entries classified as Audiobooks, Spoken Word, Books & Spoken or Podcasts are excluded from
every queue mode, both from the library copy and from catalog artist rankings. `musicLibrary` sync retains
Apple's `genreNames` and `mediaKind` for that decision; the weekly full sync refreshes existing library
rows, and the next catalog ranking read refreshes cached rankings that predate this classification.

A Last.fm name becomes an Apple artist only on an exact name match (case and accents aside); an artist
with no such match drops out of the draw. Similarity (song, artist_similar, discover, mix) comes from
Last.fm (`src/lastfm.ts`: `LASTFM_API_KEY`, else `~/.config/music/lastfm.json`) and, when Last.fm refuses
or has no key, from Apple's similar-artists list for the artist (about 20, `match` falling evenly with
Apple's order). Last.fm's error 33 ("Pro Required") refuses every method for a key whose account has no
Pro subscription; it is reported as an occurrence and Last.fm is skipped for an hour after it. A list
from either source is cached in `music_artists` for 30 days.

| variable | value |
|---|---|
| `APPLE_MUSIC_TEAM_ID` | `XMH4AVFC78` |
| `APPLE_MUSIC_KEY_ID` | `96Y764WD88`, the MusicKit key "Jared Music" (Media ID `media.com.jaredgantt.music`) |
| `APPLE_MUSIC_PRIVATE_KEY` | that key's `.p8` (`~/.appstoreconnect/private_keys/` on the Mac) on one line, newlines as `\n`, unquoted |
| `APPLE_MUSIC_USER_TOKEN` | his Music-User-Token, `~/.config/music/apple-music-user-token` on the Mac |

They live in `.env` on the Mac and the Pi and as Fly secrets on `jared-voice-worker` and `jared-desk-fly`.

The user token can only be minted by MusicKit JS in a browser (`~/repos/music/bin/apple-music-login`,
which opens a page on the Mac) and lasts about six months. A change of his Apple Account
password appears to cancel it early: a month-old token was refused everywhere three days after one. Without
a valid token every `/v1/me/*` call (library, playlists, adds, favorites, the weekly re-read) fails 401/403
after the retries, while catalog calls and `play_music` go on, from the library copy; the store country is
fixed at `us` in `storefront()` for that reason. The error says to sign in again; then copy the new token to every place above.
Apple also answers a burst of calls with 401 or 403 "Invalid authentication" while both tokens are
valid, clearing within a minute, which is why those statuses are retried with backoff rather than
treated as an expired token at once. Some responses arrive gzipped without a `Content-Encoding` header.

Catalog ids (numbers) are what adding, favoriting and playlists take; library ids (`i.`, `l.`, `p.`)
name what is already in the library, and library songs print their catalog id beside them. `recent`
is Apple's last ~90 tracks with no times; there is no fuller history in the API.

**Taking things away is the Music app on the Mac** (`src/musicApp.ts`): removing songs from a playlist,
deleting or renaming a playlist, removing songs from the library. It runs JavaScript for Automation
against Music.app and iCloud Music Library carries the change to every device. These are the one home
request only the Mac answers (`home_requests` kind `music_app`, `MAC_ONLY` in `homeRequests.ts`): the
Pi leaves them unclaimed, the Mac's home agent takes them at once, and while the Mac is asleep or away
they fail after 55 s rather than wait. The app has no idea of the API's ids, so these ops name
playlists and tracks by the app's persistent ids, listed by `app_playlists` and `app_playlist`. The
home agent's `node` (`/usr/local/bin/node`) holds the macOS Automation grant for Music; if it is ever
revoked, the first request leaves a "node wants access to control Music" prompt on the Mac's screen
and fails on the timeout.

## The front door

`front_door` (`src/switchbot.ts`) drives the SwitchBot Lock Ultra on the front door through SwitchBot's
cloud (Open API v1.1), so it needs no home network and runs on Fly, the Pi or the Mac alike. The lock
and its Keypad Touch speak Bluetooth only; the Hub Mini near the door is what puts them on the cloud.
Without the hub online, every call fails.

- `status` reads the lock live: `lockState` (locked / unlocked / jammed), `doorState` (opened /
  closed, from the door-frame magnet calibrated in the SwitchBot app) and battery.
- `lock` / `unlock` send the command, then every 1.5s check for a `door_events` row of the new state
  (the Bluetooth listeners, below) and read the cloud status, until either shows it; not there after
  30s is an error. The lock acts 5-20s after the command (the Hub Mini relays it), and the cloud
  status can trail the lock itself, so a status read inside that gap still shows the old state. This is a bounded check of the command's effect, from any machine; the row itself comes
  from the Bluetooth listener.
- `history` reads `door_events` (migration 00206), with which sources reported each change and how long
  after it was recorded (`door_event_sources`, below). SwitchBot's API has no history of its own; the
  app's log is not reachable from the API.

**Events come from the lock's own Bluetooth advertisements.** The Lock Ultra advertises its state
every second or two, in the clear (no key): `door/listener.py` scans passively on each machine near the
door (the Mac, `com.jaredgantt.door-listener`, and the Pi, `door-listener.service`, as equal peers) and,
on each changed advert, calls Supabase's `door_report()` (migrations 00208, 00209). A change lands as a
row about two seconds after it happens. Manufacturer data (company 2409), as pySwitchbot's
`process_lock2` reads the Lock Ultra, verified live for the lock bits: `[6]` sequence (bumps on a
change), `[7]` bit 7 calibrated and bits 6-3 status (0 locked, 1 unlocked, 2/3 moving, 4/5 jammed),
`[8]` bit 4 door open, `[9]` bits 6-0 battery. The moving states are not recorded.

On the Pi (BlueZ) the scan carries a discovery `Pattern` of the lock's address. Without it every BLE
device in range is a D-Bus object whose every RSSI change is broadcast system-wide, which holds
bluetoothd, dbus, wireplumber and upowerd at ~30% of a core and keeps the fanless Pi above 80°C.

**A scan can go deaf while it still runs**: on the Mac, a CoreBluetooth scan started before a sleep or
hibernation can hear nothing after the wake, and a new scan hears the lock at once. So a scan
that has itself run `SILENT_S` (5 min) without hearing the lock is restarted, every 5 minutes while that
lasts, and a restarted scan is judged after a minute (`silence()`, `door/test_listener_silence.py`):

- **It hears nothing at all**: deaf. Reported once as the error `no advertisement from the front door lock
  for Ns`, and the heartbeat stops. Judged only in a scan that has run a minute with no
  sleep in it (`slept()`): a sleeping Mac wakes for seconds at a time and hears nothing in them, and a scan
  carried through a sleep can stay deaf after it. That one is replaced once the Mac has been awake a minute,
  and the new scan is judged.
- **It hears other devices but not the lock**: out of range, which is the Mac taken out of the house (or a
  dead lock battery). One occurrence, `front door lock out of range`, and it keeps beating with
  `info: {out_of_range: true}`. The hub offers no door command to a listener whose beat says that
  (status-hub docs/DOOR.md § Bluetooth commands), so a new reader of the beat must check it too.

`front door lock heard again` marks the recovery; a scan its restart cured before it was judged is the
occurrence `front door lock heard again only after the Bluetooth scan was restarted`. The Pi's scan is filtered to the lock, so it hears nothing
else and never judges itself out of range.

**On the Pi the radio itself can stall**: BlueZ says `Discovering: yes` while the controller delivers no event
(`hciconfig hci0`, `events:` stands still), and a new scan hears nothing or is refused with
`org.bluez.Error.InProgress`. Only a new `bluetoothd` brings it back. So when a replaced scan is deaf or refused, the
listener restarts `bluetooth.service` itself (`radio_stalled()`, `restart_radio()`; passwordless sudo), once until
the lock is heard again, as the occurrence `Bluetooth radio stalled (…); restarting bluetoothd`. A silence or a
refused scan that outlives that restart is the error, and a dead lock battery shows up there. The scale's listener
registers itself again with the new `bluetoothd`. What stalls the controller is not known.

`door_report(source, lock, door, …)` is the ONE writer of `door_events`, for every source: `ble` (the
listeners), `command` (the hub's `POST /api/door`, the watch's toggle), `webhook` and `backstop` (the
hub, status-hub `server/routes/switchbot.js`). Under an advisory lock it compares the report to the
latest row and writes one row per value that changed, so a command and the advert of the same change,
or two listeners hearing one advert, are one row. A `ble` report whose sequence byte is older than the
latest `ble` row's is dropped (a slow listener's stale advert). It keeps `device_status` row
`front-door` current, battery merged rather than nulled. `test/db/door-report.test.mjs` holds the rules.

**Every report is also kept in `door_sightings`** (00211), duplicates included, so each source's
reliability and lag can be measured: `outcome` is `new` (it wrote the row), `duplicate` or `stale`, and
`lock_event` / `door_event` point at the `door_events` row holding what it reported. `sampled_at` is the
webhook's own `timeOfSample`. The backstop's 5-minute read is kept only when it wrote a row. View
`door_event_sources` gives, per change since sightings began, each source that heard it and the seconds
after the recorded row (`heard_by`); a source missing from a change is a change it never reported.
`door_events` stays the only thing anything acts on.

**Commands to the lock** (`door/commander.py`, run inside the door listener): claims the hub's `door_commands` rows (00226) and locks or unlocks over Bluetooth with pySwitchbot, using the key in `~/.config/switchbot/lock-key.json` that `door/fetch-lock-key.py` fetches once with the SwitchBot account login. No key, no commands from that machine (status-hub docs/DOOR.md § Bluetooth commands). It sends only a row whose `token` the hub signed (`door/hubsig.py`, 00313; status-hub HUB-INTERNALS § Signed command rows): anything else holding the service key can insert a row, so an unsigned one is reported and left alone. Tests: `door/.venv/bin/python -m unittest discover -s door -p 'test_*.py'`.

**Presence on the home network** (`presence/listener.py`, table `lan_joins`, 00214): a phone or watch
joining the Wi-Fi sends a DHCP Discover or Request, broadcast to the whole LAN. The listener runs
tcpdump on that traffic and writes every message, an event rather than a poll; it reports to the
responder as `presence-listener` and beats on a timer while tcpdump is alive. Mac: LaunchAgent
`com.jaredgantt.presence-listener` (plist in `presence/`, log `~/Library/Logs/presence-listener.log`),
on the door listener's venv; reading packets needs `presence/install-capture-access.sh` run once with
sudo (a LaunchDaemon that opens `/dev/bpf*` to `admin` at every boot). The Pi runs it too when it is
back (interface `wlan0`, `PRESENCE_IFACE` to override). The hub acts on the rows (status-hub
docs/DOOR.md § Arrival): which MAC is the phone or the watch is `app_settings.presence_devices`.

**Door PINs by text** (`presence/textpin.py`, launchd `com.jaredgantt.textpin`, Mac only): every incoming text that is only 4-12 digits goes to the hub's `POST /api/door/pin`, which decides (status-hub docs/DOOR.md § PIN by text or email).

**Phone and watch over Bluetooth** (`presence/ble.py`, table `presence_events`, 00217): both advertise
every second or so behind rotating private addresses. On the Mac, which shares his iCloud account,
CoreBluetooth resolves those itself, so a scan with bleak's `use_bdaddr` reports them under their real
addresses (each device's Settings > General > About > Bluetooth; listed in `DEVICES`), no key needed.
Unheard for `AWAY_S` (30 s) is away; the next advert is an `arrive` row (with `away_s`), and going
quiet is a `leave` row. A device not yet heard since start is unknown, so a restart is never an
arrival. LaunchAgent `com.jaredgantt.presence-ble` (plist in `presence/`, log
`~/Library/Logs/presence-ble.log`), under `door/bin/door-launch` for the Bluetooth grant; reports as
`presence-ble`. The Pi has no such pairing and would need each device's identity key:
`presence/read-ble-irks.sh` (sudo) copies them from the Mac's System keychain (service `BluetoothLE`,
`Remote IRK`) into `~/.config/presence/irks.json`; the phone's is there, the watch's not yet, and no
Pi listener uses them yet.

The listener runs under `door/bin/door-launch` (built by `door/build.sh`, gitignored), a launcher with
an embedded Info.plist that holds the Mac's Bluetooth grant, so the grant does not ride on the venv's
interpreter. Without the grant CoreBluetooth answers "Bluetooth device is turned off"; the listener
reports Bluetooth unavailable once per outage and retries with backoff up to ten minutes. Its
heartbeat is described under the deaf scan above. Resident memory, measured on the Mac: about 19 MB (Python with bleak) plus under 1 MB for the launcher.

The hub's backstop reads the lock every five minutes through the cloud; a change it finds that no
source recorded becomes a `backstop` row and is reported as an error, because every event path
missed it.

SwitchBot's webhook, one URL per account, points at the status hub's
`POST /api/switchbot/<SWITCHBOT_WEBHOOK_TOKEN>`. SwitchBot signs nothing, so the secret path segment is
the auth. SwitchBot accepts the registration (`queryDetails` shows it enabled) and the hub route records
a hand-made `changeReport` correctly, but SwitchBot sends nothing for this Lock Ultra: no request
reached the hub for keypad, manual or API locks and unlocks, or for the door opening and closing.
Others report the same for the Lock Ultra (OpenWonderLabs/SwitchBotAPI issues #407, #502). The route
stays in case SwitchBot starts delivering.

| variable | where |
|---|---|
| `SWITCHBOT_TOKEN`, `SWITCHBOT_SECRET` | the SwitchBot app: Profile → Preferences → About → tap App Version ten times → Developer Options. In `.env` on each machine, and Fly secrets on `jared-voice-worker` and `jared-status-hub` |
| `SWITCHBOT_WEBHOOK_TOKEN` | random; Mac `.env` and Fly secret on `jared-status-hub` |
| `SWITCHBOT_LOCK_ID` | optional; needed only once the account holds more than one lock |

`bin/switchbot-webhook` registers the hub URL with SwitchBot (replacing any other) and checks
SwitchBot reports it back. Rerun it whenever `SWITCHBOT_WEBHOOK_TOKEN` or the hub's address changes.

## The Withings scale

The Withings Body (WBS06) is read over Bluetooth by the Pi, with no Withings cloud: Withings charges a
membership (Withings+) for sending readings to any other app or to Apple Health on accounts and devices
from 13 October 2026, and the hub's cloud path (status-hub `routes/withings.js`, docs/HEALTH.md) sits idle
behind it.

    weigh-in ─▶ scale opens Bluetooth Classic RFCOMM to its bonded host ─▶ BlueZ Profile1 ─▶ scale/bridge.py ─▶ weight_log

- `scale/bridge.py` (unit `withings-scale`) registers the scale's two RFCOMM service UUIDs with BlueZ and
  waits. On each connection the WPP session proves both sides know the scale's key (`kl`) and reads every
  measurement the scale holds; weights are written with `source = 'withings'` and `external_id =
  wbs06:<user>:<epoch>`, unique, so the readings the scale resends on every connection land once (no
  SYNC_OK is sent, so the scale keeps them). Readings from before `since` in the config, and readings the
  scale could not attribute to a user (user 0, logged as a warning), are never written.
- `scale/withings_local/` is the protocol code vendored from github.com/pierosavi/withings-local (MIT;
  `UPSTREAM` has the commit). `pairing.py`'s exceptions are inlined, and `classic_pairing._is_bonded` falls back to `Device1` when BlueZ does not export `Bearer.BREDR1` (it does not on the Pi without experimental features), and `_bind_mgmt` binds the management socket through libc because Python 3.13 rejects an HCI `(dev, channel)` address; nothing else is changed.
- Setup, once: the scale in Bluetooth mode (Withings app, scale page, Wi-Fi configuration, hold the
  scale's button 3 s, Other options, I don't have a Wi-Fi); `fetch_kl.py` (his Withings email and password,
  sent only to Withings) writes `~/.config/withings/scale.json` with `since` = now; `sudo
  .venv/bin/python -I pair.py` while the scale's button is held 3 s. A battery change can lose the bond:
  run `pair.py` again. A bond alone is not enough: bonded but not yet switched to Bluetooth mode, the scale
  flashed a person icon with an X after each weigh-in and sent the Pi nothing (btmon showed no traffic).
  Switched, a weigh-in reaches the Pi within about 30 s and the bridge logs `sync: …` with each new reading.
- The `mac` Withings returns is the scale's Wi-Fi MAC; its Bluetooth address can differ (this Body answers
  at that MAC + 1, named `Body <last byte>` in `bluetoothctl devices`). Set it as `bt_mac` in `scale.json`
  and `pair.py` and the bridge use it; without it, pairing never sees the scale.
- Range is a few meters, and only the Pi can hold the bond, so the scale has no fallback machine.
- The phone's Withings app can also read the scale, over BLE. The bridge never sends SYNC_OK, so the Pi
  leaves every reading on the scale and cannot take one away from the phone. The reverse is unverified:
  whether a sync by the app clears readings before the scale reaches the Pi has not been tested. Observed
  2026-12-10: the scale paged the Pi within about 30 s of a weigh-in, and Withings' web dashboard still
  showed no reading for that day afterwards, so the app had not synced it. The Withings app's Bluetooth
  permission on Jared's iPhone is OFF (since 2026-12-10), so the Pi is the scale's only reader; it has to
  be turned back on only to set the scale up again in the app, and off again afterwards. With the phone
  out, a missed connection loses nothing: the readings stay on the scale and the next sync logs them at
  their own times.
- Cost on the Pi: about 27 MB resident at start, idle between weigh-ins.
- Tests: `scale/.venv/bin/python -I scale/test_bridge.py`.

## The Nutri-Track mirror

One account's food and sets in the nutrition-track app are copied here, one way: nutrition-track `server/lib/mirror.js`
queues every row that changes and posts it, as `{changes: [{kind: 'entry' | 'set', id, row}]}` (`row` null for a
deleted one, at most 200 a batch), to the `nutri-track` edge function (`supabase/functions/nutri-track`). That hands
the batch to `nutri_track_apply()` (00416) and answers `{applied: [ids]}`; the app keeps what is not in it and sends
it again.

- A copied row carries `nutri-track:<the app's id>` in `external_id`, and the mirror writes only rows that have one, so
  nothing logged any other way is changed. Nothing goes back: a copied row edited here is overwritten the next time it
  changes in the app.
- An exercise is matched to the catalog by its exact name, case aside; one the catalog lacks is added with the
  categories and muscle map the app sent.
- Access: the sender's token, in `X-Mirror-Token`, whose SHA-256 hex is in the function secret `NUTRI_TRACK_SHA256`.
  It is set the way the Workset one is (`CLAUDE.md` § The Workset watch writes through the `workset` edge function).
- A change that does not apply, and any thrown error, is reported to the ops responder as
  `supabase/nutri-track-function`, with the `OPS_TOKEN` / `OPS_URLS` secrets the `workset` function uses.
- Deploy: `supabase functions deploy nutri-track`. What is left before it is switched on is in nutrition-track
  `docs/TODO.md`.
- Tests: `test/nutri-track.test.mjs` (the function), `test/db/nutri-track.test.mjs` (the SQL).

## Migrations

Numbered SQL in `supabase/migrations/`, applied with `./migrate.sh` from whichever machine wrote them
— both have the CLI authenticated and the project linked. Never edit an applied migration; add
another.

    ./migrate.sh            # push, then list what is applied

`00009_dashboard_tables.sql` is numbered below migrations already applied, so the CLI refuses a plain
push until it is recorded on the project: `echo y | supabase db push --include-all` applies it (a no-op
there, every table already exists) and lets `./migrate.sh` work again.

## Tests

    npm test          # build, then the unit tests (no network, no secrets)
    npm run test:db   # the SQL tests, against a throwaway Postgres in Docker

Run both before pushing; CI (`.github/workflows/test.yml`) runs both again on every push to main.

They cover only what is easy to break and costly when it is: the ingredient rollup and produce
totals, recipe and leftover scaling, the 4am eating day, repeat expansion and lateness on dated
items, which completion times are honoured, the `now()` clock, the HTTP API's token gate, where a desk
command fails over to (`desk-routing`), and the three
SQL functions that hold shared rules, `muscle_volume()`, `desk_sessions_state()` and `door_report()`. Transports and
the Supabase calls themselves are not tested.

The unit tests import `dist/`, the code that actually runs, so `npm test` builds first. They run under
`TZ=America/New_York`, because the clock and the DST cases are only meaningful in a zone with DST.
`test/http-auth.test.mjs` starts the real `dist/http.js` with Supabase and the ops responder pointed at
a closed local port, so nothing it does reaches either.

`bin/test-db` starts Supabase's own Postgres image (`public.ecr.aws/supabase/postgres`, the version
the project runs, about 1.7GB once pulled), applies every migration in order, runs `test/db/`, and
removes the container. Each test runs inside a transaction that is rolled back. `TEST_DATABASE_URL`
points it at an existing fresh database instead (CI's service container, the same image pulled from
Docker Hub as `supabase/postgres`: GitHub's runners exhaust public.ecr.aws's anonymous data limit and
the job then fails before any test runs); `test/db/db.mjs` refuses
anything that is not local, because the tests empty whole tables inside their transactions.

Every migration must apply on a fresh database, or the run fails. Provided first are stand-ins for
what Supabase's other services own and the bare image does not run (`test/db/migrate-fresh.mjs`): the
`storage` schema, `auth.jwt()`, and `realtime.send()`, which records each broadcast in a stub
`realtime.messages` so a test can read what a function sent. A test that needs more of one of those
services needs it added there. A table made in the dashboard rather than in a migration breaks this, and also breaks
rebuilding the schema from migrations; write it down as a migration instead (00009 and 00158 are the
ones that were).

## Backups

Supabase is the only copy of every life table, so each day one machine dumps all of it to a file, and the MacBook and the
Pi both keep the files: `~/supabase-backups/supabase-YYYY-MM-DD.tar.gz` (about 150 MB), named for the local day. Three
copies: Supabase, Mac, Pi. `backup.sh` is the job on both; the code is `db-backup/`.

    ./backup.sh                     # on the MacBook: today's dump if there is none yet, then even out the copies
    bin/install-db-backup           # install or update this machine's schedule (MacBook: launchd; Pi: systemd)

- **The MacBook makes it**, at 4:15 (`com.jaredgantt.supabase-backup`, `launchd/`), or at its next wake.
- **The Pi takes over**: `supabase-backup.timer` there, at 5:00 (`db-backup/`), makes it if the MacBook has not, and reports
  that as an error, since the MacBook missed it. A try that fails is made again every hour.
- **One dump a day** (`db-backup/claim.mjs`): the day is claimed in one `app_settings` row, `supabase_backup`, by a write that
  names the value it replaces, so only one machine wins. The holder renews it every few minutes; one that is quiet for 15 minutes has died
  or gone to sleep, and the other machine takes the day. The first one, waking, sees that and gives up its own.
  A claim whose dump failed is free at once.
- **The copies** (`db-backup/copies.mjs`): after its dump, and again at 9:15, 14:15 and 20:15, the MacBook copies what
  either machine lacks to the other, so it gets the ones the Pi made while it was away, and checks that both list the same files.
  The Pi out of reach is an occurrence, and from the third day in a row an error (the days are in `.mirror-failures`).
- **Retention** (`db-backup/keep.mjs`): every 1st of the month for good, plus the latest 14 of the rest: about 2 GB on each
  machine. Only files named like a dump are ever deleted.
- **Fly has no part in it.** Jared approved the Pi as the second machine (2026-12-27). A day is missed only when the
  MacBook and the Pi are both down or both fail.

**What makes a dump count** (`db-backup/archive.mjs`): before it gets its name, the file is read back to the end, every row
must be valid JSON, and every table the database listed must be there with the number of rows that were read. Its counts are then compared with the dump
before it. A table of 100 rows or more that is now empty or gone, or a tenth of all rows gone, is an error, and
nothing is pruned on either machine while that dump is the latest. (Tables here are pruned to a third of their size on ordinary days, so a smaller table alone is not.)

**What is reported** (`mac/supabase-backup` and `pi/supabase-backup`, through `ops-job`): a failed run, the Pi making the day's
dump, a machine that died holding the claim, a damaged file, copies that differ, and, by the next dump made, every day no machine made one.
To have a dump made again, delete the day's file from the machine that made it, and from the other, then run `backup.sh` on the first.

**It goes easy on the database**, which is short of memory: one request at a time, pages of about 1 MB (at most 1,000 rows,
so a table of large rows is read a few at a time), and a pause after each page as long as the page took. It streams: one page in
memory and one table on disk at a time. A dropped connection, a 5xx or a 429 is tried again for about four minutes (a run at a wake
starts before DNS is up), and a page the database could not finish is asked for at half the size.

Measured on the Pi, 2026-12-27, with 174 tables and 1,336,388 rows (767 MB of rows, a 142 MB file): 20 minutes, 254 MB of memory at the
peak (its unit is stopped at 600 MB), 1 min 39 s of processor time, and about 270 MB of disk while it ran. A small read of the database, timed
64 times meanwhile, took 0.27 s on average and 0.57 s at worst. It refuses to start with less than 1 GB plus three dumps' worth of disk free (about
1.4 GB). The Pi had 4 GB free, and its 14 dumps grow by a few MB a day.

A dump is one `.jsonl` per table, `_auth_users.jsonl` (the login accounts without their passwords) and `_manifest.txt` with the
row counts. The tables come from the PostgREST OpenAPI root, so a new one needs no change here (the two views it lists are dumped too). A table is
read until an empty page, so a server row cap under the page size cannot cut it short.

**Data only, no schema**: the schema is `supabase/migrations/`, in git. A restore is `./migrate.sh` to rebuild it, then
`node restore.mjs <tarball> <database url>`, which empties every table in the backup and loads it. A plain
insert of the rows does not work: triggers reject `list_items`, `sets` and `desk_commands`, and the rows
the migrations seed collide with the backup's; `restore.mjs`'s header lists what it does about each. It
runs in one transaction, so a failure changes nothing, and it refuses a host that is not local unless
the host is named again with `--into`. `test/db/restore.test.mjs` proves the round trip. A dump the Pi
made (2026-12-27, 1,335,772 rows in 172 tables) restored into a disposable local database in a minute and a half, and its contents matched
the dump. The migrations' `cron.schedule` jobs run in a restored database too: `frame-slot-tick` can rewrite the
one `frame_display` row within a minute, so expect that row to differ from the dump. Quit Docker once a local restore is checked: the MacBook is short of memory. The files
in Storage are not in it: they have copies of their own (§ The uploaded files' backups). Login passwords and anything created in the dashboard and never written as a migration are in
no backup at all either, which is why `bin/test-db` fails on a migration that depends on one.

`pg_dump` is not on either machine and `supabase db dump` hangs against the pooler here, which is why this goes through
PostgREST with the service key that is already on disk. `backup.sh` reads only the `SUPABASE_*` lines of `.env`, literally: sourcing the whole
file as shell breaks on `MAPS_PRIVATE_KEY`, an unquoted PEM with spaces in it. It also widens `PATH`, since launchd starts jobs without
`/usr/local/bin`, where node is.

Logs: `~/supabase-backups/backup.log` on the MacBook, `journalctl -u supabase-backup` on the Pi. Tests: `test/dbBackup.test.mjs`, with
two folders for the machines and fake data.

### The uploaded files' backups

Every file in Supabase Storage (transcripts, shared pictures, the frame pictures, recordings, any bucket made later) is copied
each day, encrypted, to a private cloud bucket (`storage-backup/backup.mjs cloud`; Jared's yes, 2026-12-27). The frame pictures have
a second copy on the rented Mac (next section).

- **Where**: the Tigris bucket `jared-storage-backup`, billed through Fly ($0.02 per GB a month by its pricing page).
  `storage-backup/cloud.mjs` says how it is laid out. Files are encrypted on our side, names and hashes included.
- **The key** (`BACKUP_KEY`) is in `~/.config/storage-backup/cloud.env` on the MacBook and on the Pi, and a secret of the Fly app.
  **Without it the copy is unreadable by anyone**: never rotate or drop it while the copy matters. Put it back from any of the three.
- **Fly makes the copy**: the app `jared-storage-backup`, one machine started every hour (`--schedule hourly`). It makes the day's
  copy once it falls due at 10:00 UTC and otherwise exits within seconds, so a failed copy is tried again the next hour.
- **The MacBook takes over**: `com.jaredgantt.storage-cloud-backup` there, at 8 AM or its next wake, finds the last good run
  (`due.mjs`); if it began before the latest 10:00 UTC, it reports that Fly did not make the copy and makes it. Files pass through
  its temp folder one at a time, so it needs no room. A run only adds objects under names of its own, so both at once is harmless.
- **Shown to work, 2026-12-27**: after Fly's first full copy (31,399 files), no file older than that run was missing and 118 sampled files, from
  every bucket that had any in the copy, matched Supabase byte for byte. The MacBook's takeover then ran for real, told by `STORAGE_BACKUP_NOW` that the day's copy was
  still due: it copied 493 new or changed files (371 MB) in under six minutes.
- **What is kept, and the checks** are those of the rented Mac's copy below: every version and every deleted file stay for good.
  Files disappearing from `voice-clips`, `voice-attachments`, `rented-desk` and `image-edits` raise nothing, since those are
  emptied on purpose. A new bucket whose files are deleted on a schedule goes in `SWEPT` in `backup.mjs`, or its first sweep fails the run.
- **Reports** as `fly/storage-cloud-backup` (a beat every hour) and `mac/storage-cloud-backup` (daily), through `ops-job`.

**Restoring**, on the MacBook or the Pi (they hold the key). It uploads what the bucket no longer has:

    bin/restore-storage --bucket transcripts                  # deleted since the last run; changes nothing
    bin/restore-storage --bucket transcripts --go             # put those back
    bin/restore-storage --at 2026-12-28 --replace [--go]      # and undo changes made since (a date is midnight UTC)

A file deleted before the last run is no longer in the current state, so it needs `--at` with a time when it was there.
`--from rented` reads the rented Mac's copy instead: frame pictures only, but that Mac uploads them itself, which is much
faster than from home for many. To look at files, `storage-backup/restore.mjs extract` writes them into a folder.

To change it: push, then `bin/deploy-storage-cloud`; the MacBook runs its checkout. Fly's log: `fly logs -a jared-storage-backup`.

### The frame pictures' copy on the rented Mac

The buckets `non-local-frame` and `family-frame` (every family photo and video the frames show, and the pictures made
for them) are copied to `~/storage-backup` on the rented Mac each day at 5:30 Eastern, by the launchd job
`com.jaredgantt.storage-backup` there (`storage-backup/backup.mjs`). Jared cleared the frame pictures for that Mac and
said transcripts do not go there (2026-12-27); no other bucket may be added without his yes. The copy is not encrypted.
On 2026-12-27 it held 19,250 files in 4.7 GB, every one at the version Supabase had, with 144 GB of that disk free. The first
run took 21 minutes and one with little new takes seconds. 77 files were restored into a scratch bucket and matched the originals.

- **What is kept.** Each file's bytes are stored once under their SHA-256 (`files/`), and `history.jsonl` has a line for
  each version and each deletion it saw. Nothing is ever removed, so a file deleted or replaced in Supabase, by mistake
  or on purpose, stays restorable as of any run. Only a version that came and went between two runs is missed.
- **Its login** is `frame-backup` (§ Service logins): it can list and download those two buckets and nothing else. It
  cannot read `non-local-frame/holiday-edits/`, which is for voice recordings, not pictures.
- **Checks.** A download counts only at the size and MD5 Supabase holds for it. Every run looks that each stored file is
  there at its size and reads a thirtieth of them back in full; a damaged one is set aside as `<sha256>.damaged` and
  fetched again. These fail the run: a file that cannot be copied (the rest still are), a bucket that lists as empty, more
  than a fifth of a bucket deleted since the last run, and less than 10 GB of disk left over.
- **Reports** as `mac-rented/storage-backup` through `ops-job`: an error on a failed run, and a missed daily beat when it does not run.
- **When that Mac is down**, the day's new pictures are still copied, to the cloud, by Fly or the MacBook. Its own copy
  catches up at its next run. Pictures deleted from Supabase before the cloud copy began (2026-12-27) and seen by this one
  exist only here, so move the folder if that Mac is given up.

Restoring from it: `bin/restore-storage --from rented` (above). The key stays home: this machine makes a signed upload address per
file and the rented Mac uploads to them.

To change it: push, then `bin/deploy-storage-backup` (runs its tests there, then loads the job). To run it now:
`ssh mac-rented 'launchctl kickstart gui/502/com.jaredgantt.storage-backup'`. Log: `~/Library/Logs/storage-backup.log` there.

## The Supabase key

`client.ts` reads `SUPABASE_KEY` from the environment, falling back to a gitignored `.env` beside the
package so one-off `node -e` scripts work. Callers that set it themselves — the Fly app from secrets,
the voice worker from its own `.env`, the MCP from its launch config — are unaffected.

It is the **service_role** key: it bypasses RLS entirely, so anything holding it can read and write
every table.

## What a client key can reach

Two roles act for clients: `anon` (the publishable keys inside the restaurant menu app and Workset)
and `authenticated` (the frames' logins, users made by non-local-frame `bin/make-frame-user` through
the admin API). Each holds a table privilege only where a policy for it uses that verb (00307), so the
complete list of what a client can touch is `select * from pg_policies` plus the `grant execute`
lines on the frame RPCs. Everything else answers `permission denied` before RLS is consulted.

- A new table starts with RLS on (00154) and no client privileges (00307), both by event trigger. A
  table a client reaches needs its policy AND an explicit `grant <verbs> on … to <role>` after the
  create. Granting only what the policy covers is enforced by `test/db/client-grants.test.mjs`.
- `app_logs`, the menu app's usage log, takes a bounded number of rows and characters an hour from the
  app's key (00413). Rows past that are dropped, and the first drop of an hour is reported as
  `supabase/menu-app-log`; `app_log_intake` has the counts.
- Public sign-up is off (`disable_signup`, set through the Management API, not in `config.toml`), so
  the publishable key cannot mint an `authenticated` user. Only the admin API with the service key
  creates one.
- The public buckets `bottles` and `dishes` hold the menu app's product photos; every other bucket
  is private, readable only by service_role and by the frames' storage policies.

## Service logins

A service that needs only a few tables does not hold the service key. It signs in as its own auth user
(`svc-<name>@services.data-layer.local`, app_metadata `{role: service, svc: <name>}`) with the
publishable key, and RLS gives that user its tables and nothing else: each of its tables carries a
policy `to authenticated using (public.is_service('<name>'))` and an explicit grant of the verbs
(00309 on). `test/db/service-logins.test.mjs` lists every service with a write it really makes, and
checks that no other signed-in user (another service, a frame) reaches those tables.

    bin/make-service-user <name> <out-file>    # creates the user; writes the four env lines, mode 600

The file goes only to where the service runs. Sign-in is `POST /auth/v1/token?grant_type=password`,
then `apikey: <publishable>` and `Authorization: Bearer <access_token>` on every request; a token
lasts an hour, so a long-running service refreshes it. To cut a service off, delete or ban its user.

| service | user | tables |
|---|---|---|
| surf-report collector (Pi cron) | `surf` | `surf_snapshots`, `surf_hours`, `water_readings` |
| govee-mcp (Mac, Pi) and its `bin/govee-login` | `govee` | `govee_devices` (read, insert, update) |
| petlibro-mcp collector and MCP (Pi, Mac) | `feeder` | `feeder_commands` (read, claim; never insert), `feeder_feeds`, its own `device_status` row |
| litter-robot watcher (Fly `litter-robot-watcher`) | `litter` | `litter_events`, the robot's own `device_status` row (`LR4…`) |
| nutrition-track server (Fly `nutrition-track`) | `nutrition` | its own `gnl_*` tables |
| non-local-frame's photo watcher and holiday picture maker on the rented Mac | `frame-mac` | the `frame_*` tables 00379 lists, its own `worker_presence` row, the `non-local-frame` bucket |
| the session host on the rented Mac (voice-pipeline `rented-desk/`) | `rented-desk` | no table at all but `rented_desk_bell`: the `rented_desk_*` functions of 00403, which take and answer commands addressed to that machine and publish its own sessions, and adding (not reading) files in the `rented-desk` bucket. `app_settings.rented_desk` (`off`, `test`, `on`) is its switch, and a trigger on `desk_commands` refuses anything it may not be sent |
| messages-mcp's `texts.py` on the rented Mac | `texts-mac` | adds rows to `texts` and reads back only their guids; reads `text_sends` and writes how each ended, and can neither queue a text nor change its words or its recipient (00402) |
| the frame pictures' copy on the rented Mac | `frame-backup` | no table: reads the files of `non-local-frame` (but `holiday-edits/`) and `family-frame` (00411) |
