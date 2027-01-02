# Handoffs and driving a screen

The one home for how sessions use a screen: **asking Jared to do a step on it** (`request_handoff`) and
**working it themselves** (`drive_screen`). One of the capabilities in the shared `~/CLAUDE.md` § What
each machine can do. The phone and watch side (the push, the tap screen, the session view) is status-hub
`docs/HANDOFFS.md`; live video of the Mac's screen is status-hub `docs/SCREEN.md`.

## Rules are enforced by code, never by a tool description

Every rule below is kept by the **handoff agent** (`src/handoffAgent.ts`: `handoffMain.js` on the Mac,
inside `data-http` on the Pi) or by the database, not by what a tool description tells a model. A rule
that lives only in a description, or only in the session's own tool code, is followed by some sessions
and not others, and fails silently for the rest. The session's tools (`src/handoff.ts`) may do the same
thing first, for a quicker answer, but the agent is where it is guaranteed.

Two things keep the code current everywhere: the data MCP each session runs reloads every new build into
the running session (CLAUDE.md § A running session picks up a rebuild by itself), and each machine's
`pull-repos` restarts its agent on a data-layer change (the Mac through `bin/restart-handoff-agent`, which
waits until no screen share is live).

| rule | enforced by |
|---|---|
| A `pi-browser` handoff names the part of the page his step is in | `framingError`, refused at the call |
| A session has one ask open; a new one ends the old | agent `retireOlder` on every ask that arrives |
| One row per screen per session: driving a screen ends its asks on that target, asking for a screen ends its drives there | agent `opened` (`retireOlder`, `endDrives`) |
| One ask on a screen at a time; one he is not touching makes way | agent `takeFront` / `promote` (`queued`) |
| Opening the Mac's live view from an ask puts that ask's app and tab back in front | agent `showAsk` |
| A session is told what is really in front, with the screenshot | `request_handoff`'s answer (`upMessage`) |
| An ask names the outcome that ends his step (`done_when`, optionally `done_url`) | `outcomeError`, refused at the call |
| The session is woken when that outcome shows, not at every pause, and closes the ask itself; he is never asked to press Done | agent `nudge` → `pauseVerdict` → `activityMessage` |
| An ask untouched for 3 h expires, open or queued, without waking its session | agent `expireAsk` (`askExpired`, `HANDOFF_ASK_EXPIRE_MS`) |
| A session's drive left open expires | agent `expire` (`HANDOFF_EXPIRE_MS`) |
| A tap lands only on the screen he saw | agent `act` (`diffFraction`) |
| A handoff whose machine is down is reported | `sweepMissed` |
| A session's AppleScript does not change the Mac's screen while he is on it (input in the last 2 min, which his screen share and handoff taps count as) | claude-config `mac/bin/screen-guard` (PreToolUse on Bash) |

## Asking him: `request_handoff`

Whenever a session needs Jared to do something on a screen that it cannot do itself, it calls
`request_handoff(target, note)`. It is the only way a session asks him to act on a screen, never a
sentence in a reply.

**On the Mac, an ask is something put in front on the Mac's screen, and a link.** No screen is sent to him: the
link (and the push) opens the live view of the Mac, the same one the session bar's button opens, and he works
there. Sessions speak of it that way ("PayPal's sign-in is up on the Mac", with the link), never as a screen handed
to him or something on his phone (`linkLine`). Two things keep that true:

- **When it goes up, the session is told what is really in front.** `request_handoff` answers with the app, the
  Chrome tab's title and address, and the screenshot. Claude in Chrome can work a tab that is not the one showing,
  so a session names its page with `tab` (its Claude in Chrome tab id, which is also AppleScript's) and the agent
  selects it; an id Chrome does not have fails the ask.
  Chrome is read and moved through ScriptingBridge (`CHROME_SCRIPT`), which reaches the process named. With two Chromes
  running, a script's `Application(<pid>)` can be answered by the other one: do not go back to it.
  macOS now and then says a running Chrome is not there; `chromeWins` asks again twice, each counted, and only a third
  miss is an error. Try the script only from the Mac's desktop session (the agent, or a session there): over plain SSH
  the lookup always fails, and `tell application "Google Chrome"` puts a permission prompt on his screen.
- **When he opens it, it is put in front again** (`showAsk`, `src/handoffFront.ts`). He often comes minutes or hours
  later, and other sessions, his own use of the Mac and dialogs all move what is in front in between. The ask records
  what it was showing (`handoffs.showing`), and the hub sends a `show` action when he taps the link, the push, or the
  session's Mac button. A queued ask he opens takes the screen, and the one there goes back in the queue. An ask that
  expired comes back to life, since its session was never told and its link is still in the reply, unless that session
  has asked again since. One that ended any other way moves nothing. A system dialog on screen stays on top, with the ask's
app raised beneath it: during the step nothing is raised under a dialog, since that would take his typing out of it.

The recorded tab is not put over a page that opened after the ask once he has started on the step: that is a card form
or bank check his step opened. Coming back to a Mac view he already had open is a `soft` show, which moves nothing once
he has started; a view reconnecting by itself sends none. Each show logs what it found in front
(`opened by him (show): Notes was in front, now Google Chrome, tab put back`), which is the measure of how often it matters.

**On the Pi's browser, and on the watch,** he gets a screenshot: where he taps is clicked on the real screen, what he
types is typed there, and a new screenshot follows each action until he presses Done or Cancel.

**Nothing waits for him.** The tool call returns once the screenshot is up and the session ends its
turn. When the handoff ends (Done, Cancel, or a failure), the agent sends the session a follow-up
starting `[Handoff <id>]` saying how it ended (`tellSession` in handoffAgent.ts), and that message starts
its next turn. A call held open until he finished is the attractive design and it fails: Claude Code
kills a tool call silent for 30 minutes, which leaves the handoff open with nobody behind it. Only a
caller with no `HUB_SESSION_ID` (no session to wake) still waits for the end.

| target | the screen | answered by |
|---|---|---|
| `mac-screen` | the screen, cropped to the session's `region`, with `app` (its owner name as `hands windows` lists it) brought to the front first, unless it is already there with a window on screen (`alreadyUp`: an app with a menu or popover open answers no Apple Events until it closes, so raising it again would stall the step 10 s); the display captured is the one that app is on. A handoff is a view of the screen, not of a window: no window is chosen or raised. A system dialog on screen (SecurityAgent's "wants to make changes", the Touch ID sheet, UserNotificationCenter's privacy prompts such as "node wants access to control Music"; `hands dialog`) overrides this on both Mac targets, and makes `app` optional (`hands windows` lists only layer-0 windows, so these never appear there): nothing is brought forward while one is up, because that moves the keyboard focus out of the dialog and his typing lands in the window behind it, and the picture is framed on the dialog. An app with no window at all (Keychain Access between its prompts) shows the main display. An app that is not running is started by the first step of a handoff only: one that quits later (a tap on Installer's Close) is left quit and the main display is shown (`appRaiser`), because `activate` would start a stray copy. Whatever the agent starts gets a bare environment, never the agent's keys (`appEnv.ts`): Installer writes every variable it is given to `/var/log/install.log`, readable by every account. While the Mac is locked nothing of his session can be captured (a region capture fails with `could not create image from rect`, a whole-screen one is black), so a Mac handoff or drive then fails with `the Mac is locked: …` (`handoff.ts` `MAC_LOCKED`), reported as an occurrence rather than an error; waking the display does not help. `handoffs.window_id` (00216) is inert: nothing writes or reads it | `handoffMain.js` on the Mac (launchd `com.jaredgantt.handoff-agent`) |
| `mac-chrome` | his Chrome, found by pid (the main `Google Chrome` process with no `--user-data-dir`, since an on-demand second Chrome can be running and AppleScript's "Google Chrome" may mean either) and raised with `hands activate`, checked in front (an app at a password prompt, such as Terminal at `sudo`, makes macOS ignore the raise: Finder is opened through LaunchServices in between and the raise retried, and a Chrome still not in front fails the action rather than let his keys go to that prompt; a Chrome with no window on screen is sent `reopen`), as it stands for every screenshot and tap: whatever window Chrome has in front. A tab is selected only when the ask goes up and when he opens it (above), never per step: a page he works through opens windows of its own (a card form, a bank's check) in front of the one he was on, and selecting a tab before each screenshot or tap puts the old window back over the new one, so he sees the unchanged page and each tap opens another copy behind it | the same |
| `pi-browser` | the Pi's automation browser, over CDP on :9223 | data-http on the Pi (`HOME_AGENT=1` turns it on; `HANDOFF_TARGETS` overrides) |

**Jared gets a link, every time.** The tool's answer carries `/handoff/<id>` on the hub, and the session puts it in its
reply; he should never have to look for the notification. In the hub app a tap on it does what the notification
does (status-hub `public/handofflink.js`); in a browser it is the tap page.

**A Mac handoff is the whole screen, unframed.** His phone opens its plain live view of the Mac (status-hub
`docs/SCREEN.md`), where he can tap and type anywhere; nothing about the handoff scopes or frames it. A
`region` on a Mac handoff is optional and frames only the watch's picture. **A `pi-browser` handoff carries
its framing, or it is refused** (`framingError`): a `region` or a `selector`, because its phone view is a
screenshot. Either way the session takes the screen to his step first (navigates, fills every field it
knows, clicks through to the payment or the sign-in): he is asked only for what only he holds, a password,
a code or a decision.

**To do: a live view for `pi-browser` handoffs.** On the Pi he gets screenshots to tap, not a live screen,
so while he types nothing visibly changes and the handoff reads as broken even when it is working. The
Mac's live view (status-hub `docs/SCREEN.md`) is the shape it should have. Not started.

"Pull up X" from him is a handoff too: he is rarely at the Mac when he says it, so a page opened there
with `open` is in front of nobody. claude-config `mac/bin/open-guard` refuses that `open` at the moment
a session tries it.

**On the screenshot tap screen and the watch, he starts on the part that matters and can pinch out to the rest.** Each screenshot is the whole
display (Mac) or viewport (Pi), stored as `full_image`, with `focus`: the session's `region` (fractions
of the screen or page) or, on the Pi, `selector` (that element plus a 24 px margin, followed as the
page changes), as fractions of it. The phone frames `full_image` on `focus`. `image` is the focus
cropped out (`cropPng` in `src/pngDiff.ts`) for the watch, whose Full/Crop toggle is the `view` action,
flipping `handoffs.whole`. A tap carries `full` when it was measured on `full_image`; it is placed in
the rectangle the screenshot it was made on showed: the agent keeps each handoff's last 8 in memory, by `seq`
(`src/handoffShots.ts`). It takes a fresh screenshot of every open handoff
when it starts, and an action on one with no screenshot held is dropped and answered with the screen as
it is now, so a restart never ends a handoff. A share asked while the agent restarts (nobody subscribed) is claimed and answered at start if it is under 20 s old. A restart does end every live screen share (its helper
dies with the agent), so restart it with `bin/restart-handoff-agent`, which waits until no share is open. A bare `launchctl kickstart` of it is refused on the Mac by claude-config `mac/bin/restart-guard`.

An ask he is not touching never holds the screen: a newer ask on the same screen puts it back in the
queue (`takeFront`). An ask expires after 3 h (below). **A drive expires** (a session's own screen, `drive_screen`),
30 minutes (`HANDOFF_EXPIRE_MS`) after its last activity: when it opened, its last action, or
his last input through a screen share of the Mac (`active_at`, which the screen agent writes and counts
in `taps` / `typed`). A session that dies mid-drive otherwise leaves it open with nobody behind it. The expiry counts an
occurrence (`[handoff] <id> expired: a drive untouched for N min`) and tells the session.
Screenshots are not activity, so the fresh ones taken at start never keep a forgotten drive alive. The
timer is held in memory per drive and re-armed at start.

**An ask expires, quietly.** `HANDOFF_ASK_EXPIRE_MS` (3 h) after its last activity (being opened, a
tap, typing, screen-share input), an ask still open or queued is cancelled with the error
`expired: untouched for 3 h` (`expireAsk`, rule `askExpired` in handoff.ts), and the next queued ask on that
screen opens. Its session is NOT woken: a step left that long is one he did another way or is done with,
and a wake makes the session re-read its whole conversation to produce nothing. A session that later
needs the step asks afresh. The timer is held in memory per ask; at start the agent ends every ask already
past it before opening or queueing anything, so an old ask never comes back to his phone after a restart.

**A session has one ask open at a time.** A new `request_handoff` from a session cancels its earlier asks
still open (`superseded: …`), and `drive_screen` `open` cancels its asks on that target: he answered the
old one some other way (at the Mac itself, usually) or the session moved on. An open one is cancelled
through the agent (a `cancel` action with `source` `session`), so it is what opens the next in the queue;
an end the session made itself is never sent back to it as a follow-up. Without this every re-ask stays
on his phone beside the one it replaced.

**At start the agent applies the same rules to asks left across the restart** (open and queued): each
session's newest only, then the newest per screen in front, the rest queued.

**A screen takes one ask at a time.** The Mac's display has one keyboard focus, so another session's ask
open there (its keychain dialog holding the focus) would take his typing. An ask made while another is
open on the same screen (both Mac targets are one screen) is `queued`: no screenshot, no push, and
`request_handoff` answers that it is queued. Only an ask he is working on holds the line: one with no
activity for `HANDOFF_ACTIVE_MS` (2 min; an action, screen-share input, or being opened) goes back to the
queue and the new one opens, because a forgotten ask holding the screen means the one he is waiting for
never reaches his phone. When the open one ends however it ends, `tellSession` opens
the oldest queued one, which is when it is pushed. **An ask put back in the queue wakes nobody**: its session is not told (it is
waiting for the ask's end, and a wake per requeue re-read its whole context for nothing); the ask comes back
to his phone when the screen frees up, unless it expires first. A queued ask has no screen, so the agent takes
only a close on it and `drive_screen` refuses any other op there at once. A session's own drives never queue. The agent also retires a session's other waiting asks whenever that session's new one arrives, so a session whose tools predate `supersede` obeys the rule too.

**Typing on the Mac presses the real keys** (`hands/typing.swift`, for `drive_screen`, a handoff and the live
screen alike): each character is its own key, with Shift itself held for a capital or symbol. Text carried on key
code 0, or set beside the right key code, works in ordinary Mac apps, but NoMachine then reads every character as
"a". Characters no key types, and texts over 200 characters, go as carried text. `hands typeplan` prints the keys
without pressing them.

**Where his typing will go is read with every Mac screenshot** (`hands focused`: the front app's focused
field through Accessibility, which reaches a SecurityAgent dialog's fields too) and stored as
`typing_into` {label, secure, x, y, w, h}, the rectangle in fractions of `full_image`. The phone outlines
that field and names it on the Type button: a tap that lands a field away from where he aimed moves the
focus, and without this the next thing he types goes into a field he cannot see is focused.

A value the session knows (his email, an address, a card number he gave it) the session types itself
before asking; there is no way to pass one to him to type. A one-time code is always his to enter: the
session says so up front, and the `note` says where the code is.

**A tap, typing or key is acted on only if the screen still matches the screenshot he made it on.** The
agent captures the screen again first; if the window moved or resized, or more than
`HANDOFF_CHANGED_FRACTION` (5%) of its pixels changed (`src/pngDiff.ts`), nothing is done, the action
is marked `the screen changed`, and he is sent the screen as it is now. The tolerance passes a blinking
caret or a small animation; a scrolled, navigated or covered page is stopped. A tap from the watch (one without `full`) is
also dropped when more than 10% of the small square around its spot changed (`diffAround`, `CHANGED_NEAR`): he places a
target there and presses Click later, long enough for a dialog far under 5% of the screen to cover the spot. On the Mac the window is
brought to the front before every action, since another app may have come forward since the screenshot; when
that fails and another app is in front, the action fails rather than going to it.

**Actions on one handoff run one at a time, in the order they arrive**, each checked against the screenshot
it was made on (`handoff_actions.seq`), not the newest: a second quick tap on a screen the first one
replaced is dropped, and quick taps on a screen that stays the same are all done. An action with no `seq`
is checked against the newest. Endings wait their turn too, so text sent just before Done is typed first.

A screen exists on one machine, so there is no fallback: a handoff whose machine is down is never
claimed, and `sweepMissed` reports it. A `drive_screen` open that waits out its 30 s already raised
the error itself, so it ends its row `failed` and sets `claimed_by` (`<host>:unanswered`): the sweep reads
only `claimed_by`, and a row left unclaimed would be reported a second time.

**Tables:** `handoffs` (the screen, its newest screenshot and `seq`, status `new → (queued →) open → done |
cancelled | failed`) and `handoff_actions` (each tap, hover, scroll, drag, text, key, refresh, done, cancel). Typed text is in
`handoff_actions.text` only until the agent has typed it; it is then nulled, and the session is told only
how many times he typed.

**The Mac needs two grants on `hands/bin/hands-launch`:** Screen Recording (window captures and titles)
and Accessibility (posting clicks, scrolls, drags and keys). macOS ties a grant to the binary's signature, so
`hands/build.sh` builds the launcher only when it is missing; rebuilding it voids both grants. `hands`
(`hands/hands.swift`) is rebuilt freely: it runs as the launcher's descendant and uses its grants.

## Driving a screen: `drive_screen`

`drive_screen` lets a session work a screen itself, from any machine, the Fly machine included: the
Mac with one app in front (`mac-screen`), his Chrome on the
Mac (`mac-chrome`, signed in to every account), or the Pi's automation browser (`pi-browser`). It is how
work that needs the Mac gets done when the session cannot run on the Mac, for example renewing the
Mac's Claude login from Fly when that login has expired.

It rides the handoff machinery: `open` inserts a `handoffs` row with `driver = 'session'`, and each
`tap` / `type` / `key` / `look` inserts a `handoff_actions` row and returns the agent's next
screenshot, as an image. `close` ends it, and the session must close what it opens (an unclosed one
expires after 30 minutes untouched). A drive no agent ever claimed (still `new`: the agent's realtime was
deaf when it was opened) has no agent to carry a `close`, so `close` marks that row `cancelled` itself
(`closesOnTheRow`). An `open` no agent claims within 30 s marks its own row `failed` and throws an
error naming the machine that serves the target (`agentHint`): for `pi-browser` that is data-http on the
Pi, which is stopped whenever the Pi's services are, and `mac-chrome` holds the same signed-in accounts.
Every agent beats a `worker_presence` row per target it answers (`handoff-<target>`, every 30 s). A failed beat
is an occurrence, and the third in a row, which leaves the row stale, is an error (`beatFailureLevel`). An `open`
is refused at once, reported as nothing more (`agentGone`, `goneMessage`), when the machine serving the target
is not beating: its session-host row (`desk` for the Mac, `pi-desk` for the Pi) is over 90 s old, which is the
Mac asleep or the Pi off the network. Nothing wakes a sleeping Mac, so waiting out the 30 s there only turned
each try into an incident; the machine's own heartbeats carry its absence. `pi-browser` is also refused when
its own agent row is over 90 s old while the Pi beats (data-http stopped). A Mac agent whose row is stale while
the Mac beats keeps the 30 s wait, so a broken agent still ends in the reported timeout. A missing row keeps
the wait.
`request_handoff` follows the same two rules: refused at once when nothing can answer that screen, and failed
with the same error when no agent takes it within 30 s, so a session is never left waiting on it.
**A handoff that has ended stays ended**: the agent writes a screenshot or a failure only while the row is
still `new`, `queued` or `open` (`updateLive`), because it can end while the picture is being taken.
**One realtime channel serves a whole drive** (`watchDrive`, `driveStep`): it starts joining before the row is
inserted and is held between steps until the drive ends or goes 10 minutes without a step. The channel can be up
before the insert lands, so the watch's own reads wait for it; one that finds no row after that is reported. Realtime
delivers nothing until a channel has settled (up to 1.5 s after SUBSCRIBED) and most steps are answered in 1-3 s, so a
channel per step would leave many of them to the 3 s backstop read. A channel that errored, closed or was caught deaf is replaced
at the next step. A step's answer can also land just as the backstop reads, with its event still in flight: the step is
answered at once, and the event then has the rest of the 2 s grace to arrive. If it does, nothing is reported; if
not, the channel is deaf.

The differences from `request_handoff`:

- **Jared is pushed but not asked.** The hub sends the usual handoff push, so he sees a session working
  that screen and can watch it; its note says what the session is doing. Nothing waits on him.
- **A session ends its own handoff when it can see the step is done** (`drive_screen` `close` with the
  handoff's id; `look` too, for any handoff whose `session` is the caller's). Ownership is by conversation
  (`ownsHandoff`): an ask raised before a resume, eviction or transfer is still the session's, though its
  `HUB_SESSION_ID` changed. It is told when to look by
  the OUTCOME it named, not by each step he takes. `request_handoff` requires `done_when` (the end state as
  it shows on screen) and takes `done_url` (part of the address the page reaches). Each time his input on an
  open ask (tap screen or live share) goes quiet for 5 s, the agent checks that outcome itself
  (`src/handoffOutcome.ts` `pauseVerdict`): the page address (his own Chrome's, read by pid through ScriptingBridge: `chromeAddress`) against `done_url` with no model (pi-browser
  over CDP, mac-chrome through `osascript`), else a screenshot judged against `done_when` by `claude -p
  --model haiku` on the subscription, with no CLAUDE.md, settings or MCP servers loaded (about 5k tokens and
  3 s a verdict). Only a reached outcome sends the session its `[Handoff <id>]` message (`activityMessage`,
  saying what the check saw). A pause before it shows wakes nobody and logs `outcome not shown yet`: a
  session woken at every pause re-read its whole context (about 250k tokens) each time, up to 14 times for
  one handoff. On the Mac the check captures the screen as it stands (the rect last shown, else the main
  display) and raises no app, since he is working it live. A check that cannot be made (the judge fails,
  the address cannot be read and nothing else is given) wakes the session as before and is logged as an
  error, so it reaches the responder; an unreadable address with a screenshot to fall back on is a warning.
  An ask from before these fields existed has neither and wakes at every pause. The check runs only on a
  pause: an outcome that appears after his last input with nothing more from him (a slow page) is seen when
  the handoff ends, so `done_when` names the state his last action produces, loading
  included (the judge counts a page still loading after the final action as reached). A shell `until` loop on the Mac's Chrome tabs is no substitute:
  `osascript` lists no tab the Claude extension is driving. The check runs in the MCP process, so a
  session whose MCP server started before an ownership change still refuses until it is restarted.
- **Driving a screen ends the session's asks on that target**, and **asking him for a screen ends the
  session's drives on it** (`opened` in handoffAgent.ts, `retireOlder` / `endDrives`): one row per screen
  per session, kept by the agent whatever version of the tools the session runs.
- **Handing him a screen the session is already driving reuses it.** `request_handoff` on the same
  target (and app) as this session's open drive converts that row in place (driver cleared, the new note,
  framing and suggestions set, a refresh taken), so his phone shows one handoff for one screen, never a
  second copy of the drive. The session cannot drive it after that.
- **Its end is not reported to the session** (`tellSession` skips `driver = 'session'`), because the
  session closed it itself; reporting it read as "Jared finished".
- **`open` reports `idle_s`**, the seconds since the Mac last had input from him. A few minutes or less means he
  is at it. The clock underneath (`ioreg` `HIDIdleTime`) restarts on input a session posts too, so the agent reads
  it around each action of a drive (`HisInput`): while the last input is still the session's own, `idle_s` counts
  from his last input before it. The agent holds this in memory, so for 5 minutes after it restarts a session's
  earlier click can still read as his. His taps on a handoff, and his input through a live screen share, are his.
- **A Mac drive opens only after 5 minutes without his input (`inUseRefusal`), unless `requested: true`**:
  he asked for this on his screen (put a movie up, move a window), so it opens at once. He wants to know
  his screen is being driven, not to be locked out of it; the banner and push say so either way. The
  window-moving AppleScript guard (claude-config `mac/bin/screen-guard`) works the same way: a command
  starting with `JARED_ASKED=1` runs at once and pushes him a notice.
- **A locked Mac refuses a drive** with `the Mac is locked: …` (`MAC_LOCKED`): only unlocking it at the Mac helps. The
  session is told and it is counted as an occurrence, not raised as an error (`openFailure`).
- A step on a screen that changed since the last screenshot is dropped and answered with the new
  screen, exactly as for his taps; the caller looks and retries.
- **Everything a mouse and keyboard do:** `tap` (with `modifiers` held), `double_tap`, `right_tap`,
  `hover`, `scroll` (`direction`, `amount` in screens of the screenshot, default 0.8, at the point given
  or the middle), `drag` (x, y to x2, y2), `type`, and `key`: any named key (arrows, space, page up/down,
  home/end, delete, f1-f12, …), letter, digit or punctuation mark, with modifiers joined by `+`
  (`cmd+a`, `cmd+shift+z`). `handoff.ts` `normalizeKey` / `actionRow` decide what is valid and write the
  row (`handoff_actions.params` carries a tap's button, clicks and modifiers, a scroll's direction and
  amount, a drag's end, 00244); `hands click|move|scroll|drag|type|key` posts it on the Mac (every event with
  exactly the modifiers asked for, none by default: a sourceless event otherwise takes the session's
  modifier state, which a posted `cmd+t` leaves holding Command, so typing after it lands as shortcuts and a
  click as a cmd-click; `screenshare` posts the same way) and DevTools
  `Input.dispatch*` on the Pi (`cdpKey`). The Pi's browser is a Linux Chrome, so its shortcuts are `ctrl`
  ones. A scroll, drag or hover is checked against the last screenshot like a tap; keys and typing from a
  session are not. `hands scroll` sends the distance as wheel steps of 100 points, at most 40 of them (a long
  scroll takes bigger steps): each post can wait on the app taking the last one, and every `hands` run is
  killed at 15 s, which a 15-screen scroll in 120 steps outran. A killed run fails `hands … timed out after
  15 s and was killed`.
- **A Terminal on the Mac is refused while the Mac can start a session** (`terminalRefusal`): it is a visible
  window that takes focus in front of whoever is at the Mac, and a click outside it sends the typing elsewhere. A
  session that needs a shell on the Mac moves there with `transfer_session` (machine `mac`) and runs headless in
  tmux. The Terminal stays open to a session only when the Mac cannot start one (its desk host down or its Claude
  login expired), which is the case renewing that login from Fly needs.
- **A Terminal it opens is a window of its own, and closes when the drive ends** (closed, failed or
  expired). The agent records the new window's shell tty at `open` and, at the end, asks the Mac
  orchestrator to close it (`close_window`), because the agent has no Automation grant for Terminal.
  The orchestrator closes it only while nothing but the shell is running there.

**The same process answers live screen shares** (`screenAgent.ts`, table `screen_shares`): the phone's
WebRTC offer arrives as a row and `hands/bin/screenshare` (`hands/screenshare.swift`) answers it,
streams the display and posts the phone's input, under the same two grants. `hands/build.sh` fetches the
pinned WebRTC framework it links into `hands/vendor`. The whole design is status-hub `docs/SCREEN.md`.

**The screenshot after an action waits `HANDOFF_SETTLE_MS` (1.2 s).** No event says a screen has
finished changing after a click; a result still in motion is what the Refresh action is for.
