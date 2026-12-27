// THE BEDROOM TV — a TCL Google TV, not the wall (the Pi's kiosk TV that set_wall drives).
//
// A command is a tv_commands row (00135). The hub pushes each insert to the TV's companion app
// (google-tv repo, docs/VOICE.md), which does it on the TV and answers by filling `result`. This waits
// for that update on a realtime subscription rather than polling, and gives up after TIMEOUT_MS.
import { randomUUID } from 'crypto';
import { getClient } from './client.js';
import { commandRow } from './realtime.js';

export const OPS = ['power', 'brightness', 'contrast', 'night', 'volume', 'open', 'launch', 'sidebar', 'overlay', 'now', 'media', 'key', 'input', 'sleep', 'played'] as const;
export type Op = (typeof OPS)[number];

// Long enough for a volume walk of many key steps. An op that may wake the TV first gets longer: the
// Pi's Wake-on-LAN, the screen coming on and the app reconnecting (google-tv docs/POWER.md).
const TIMEOUT_MS = 15_000;
const WAKE_TIMEOUT_MS = 45_000;
const WAKES = new Set<string>(['power', 'open', 'launch', 'input']);
// The Pi's `check`: Apple TV's title page and its Play, then sound starting.
const CHECK_TIMEOUT_MS = 40_000;
// How long the open follow-up waits for the app to start sending sound. A streaming app cold-started by a
// link on a TV just woken from off can take about 20 s to play (Max: launched 4 s after the wake, its
// player session up 17 s later with no key pressed), so a shorter wait reports a film about to play as
// not playing. The wait ends the moment sound flows, so the length costs nothing when it plays.
export const OPEN_SOUND_WAIT_S = 35;

// Apps by their spoken name, to their package (installed on the TV, checked 2026-10-30).
export const APPS: Record<string, string> = {
  youtube: 'com.google.android.youtube.tv',
  netflix: 'com.netflix.ninja',
  prime: 'com.amazon.amazonvideo.livingroom',
  disney: 'com.disney.disneyplus',
  hulu: 'com.hulu.livingroomplus',
  max: 'com.wbd.stream',
  tubi: 'com.tubitv',
  appletv: 'com.apple.atve.androidtv.appletv',
  youtubemusic: 'com.google.android.youtube.tvmusic',
  youtubetv: 'com.google.android.youtube.tvunplugged',
  // The TV Guide, in the TV's own companion app (google-tv docs/GUIDE.md; tvGuide.ts).
  guide: 'com.jaredgantt.tvcompanion',
};

// `media` actions, done on whatever is playing through its media session (google-tv TvLink). Only play
// and pause: a skip is a seek from the session's position, which is its app's claim extrapolated, and
// an app that says it is playing when it is not (Apple TV) makes that a jump to nowhere.
export const MEDIA_ACTIONS = ['play', 'pause'] as const;
// Remote buttons, pressed by the Pi over adb (tvHome.ts): an app on the TV cannot inject keys.
export const KEYS: Record<string, string> = {
  back: 'KEYCODE_BACK', home: 'KEYCODE_HOME', up: 'KEYCODE_DPAD_UP', down: 'KEYCODE_DPAD_DOWN',
  left: 'KEYCODE_DPAD_LEFT', right: 'KEYCODE_DPAD_RIGHT', select: 'KEYCODE_DPAD_CENTER',
};

// A level setter reads the level first and answers with it as `before`, so "what was it before?" and
// "put it back" have an answer however long after the change it is asked. The TV reports only the value
// after a set, and nothing else keeps the old one.
const LEVELS = new Set<Op>(['volume', 'brightness', 'contrast']);

// Every playback answer is checked on the TV itself by the Pi (tvHome.ts), because an app's media
// session reports only what the app claims: Apple TV's says PLAYING over its title page's trailer and
// over a stopped film. The app answers `now`, `media` and `open`; the Pi says whether that app is
// actually sending sound, and whether Apple TV is sitting on a title page. An `open` is followed up by
// the Pi whoever wrote it (the phone's TV Guide too), so the tool waits for that row's `outcome`.
const APPLE = /com\.apple\.atve\.androidtv\.appletv|tv\.apple\.com/;

/** The app an `open` is meant to land in: the `app` it was given, else the package an `intent:` link
 *  names. Null for a bare URL with no app, which any app may handle. */
export function openTarget(args: Record<string, unknown>): string | null {
  if (args.package) return String(args.package);
  const m = /;package=([^;]+)/.exec(String(args.url || ''));
  return m ? m[1] : null;
}

/** The app's answer `r`, corrected by the Pi's look at the TV `c` (tvHome.ts inspect). For an open,
 *  `c.target` is the app it was meant to land in, and anything else in front is a failed open however
 *  much sound it is making: a cast YouTube video takes the screen back from the app it opened. */
export function judge(r: Record<string, any>, c: Record<string, any>): Record<string, any> {
  if (!r.ok) return r;
  if (!c.ok) return { ...r, verified: false, verify_error: c.error };
  const out: Record<string, any> = { ...r, playing: !!c.playing };
  if (c.foreground) out.foreground = c.foreground;
  if (c.target && c.foreground && c.foreground !== c.target) {
    out.ok = false;
    out.playing = false;
    out.state = 'not in front';
    delete out.position_s;
    out.error = `opened, but ${c.foreground} is in front instead of ${c.target}${c.reopened ? ', even after stopping it and opening again' : ''}`;
    return out;
  }
  if (c.profile) out.profile = c.profile;
  if (c.pressed) out.pressed = c.pressed;
  if (c.title_page) {
    out.state = 'title page';
    out.button = c.button;
    delete out.position_s;
    out.ok = false;
    out.error = c.sells
      ? `not playing: Apple TV is on the title page, whose button is "${c.button}", which sells something, so it was not pressed`
      : c.pressed ? `not playing: pressed "${c.pressed}" and the title page is still there`
      : `not playing: Apple TV is on the title page, whose button is "${c.button}"`;
    return out;
  }
  const same = !r.package || !c.foreground || r.package === c.foreground;
  if (c.playing && same) out.state = 'playing';
  else if (!c.playing && r.state === 'playing') {
    // The session says playing and no sound is coming out: its position is a count from a stale report.
    out.state = 'not playing';
    delete out.position_s;
  }
  return out;
}

export async function command(op: Op, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (op === 'open') {
    const row = await send(op, args, (n) => !!(n.done_at && (n.checked_at || n.result?.ok === false)));
    if (!row) return { ok: false, error: 'no answer from the TV' };
    if (!row.done_at) return { ok: false, error: 'the TV app never answered the open' };
    if (!row.checked_at) return { ...row.result, verified: false, verify_error: 'the Pi did not report what the open led to' };
    const out = judge(row.result, { ok: true, ...row.outcome });
    if (out.ok && !out.playing) { out.ok = false; out.error = row.outcome?.error || `opened, but ${out.foreground || 'nothing'} is not playing ${OPEN_SOUND_WAIT_S} s later`; }
    return out;
  }
  if (op === 'now' || op === 'media') {
    const r = await answer(op, args);
    if (!r.ok) return r;
    const play = op === 'media' && args.action === 'play';
    // `play` on an Apple TV title page means its Play button, which only a key press reaches; a pause is
    // read a moment later, once the last of the sound has gone out. The title page's trailer reports no
    // length and the film does, so a length rules the page out and spares reading the screen (seconds).
    const apple = APPLE.test(String(r.package || '')) && (play || !r.duration_s);
    const c = await answer('check', { apple, play, wait: play ? 5 : 0, delay: op === 'media' && !play ? 1 : 0 });
    return judge(r, c);
  }
  if (!LEVELS.has(op) || args.value === undefined) return answer(op, args);
  const read = await answer(op, {});
  const after = await answer(op, args);
  return read.ok && read[op] !== undefined ? { ...after, before: read[op] } : after;
}

async function answer(op: Op | 'check', args: Record<string, unknown>): Promise<Record<string, any>> {
  const row = await send(op, args, (n) => !!n.done_at);
  return row?.done_at ? row.result || { ok: false } : { ok: false, error: `no answer from the TV in ${timeout(op) / 1000}s` };
}

// The open's follow-up on the Pi: the app staying in front (4 s, or 10 s when it has to be opened again),
// Prime's picker (up to 20 s), Apple TV's title page and its Play (up to 20 s), then sound starting (up
// to OPEN_SOUND_WAIT_S), after a wake.
const OPEN_TIMEOUT_MS = 125_000;
const timeout = (op: string) => op === 'open' ? OPEN_TIMEOUT_MS : op === 'check' ? CHECK_TIMEOUT_MS : WAKES.has(op) ? WAKE_TIMEOUT_MS : TIMEOUT_MS;

/** Writes the command and resolves with its row once `done` holds for it, or with the last row seen
 *  (null if none) when the time runs out. */
async function send(op: Op | 'check', args: Record<string, unknown>, done: (row: any) => boolean): Promise<any> {
  const sb = getClient();
  const id = randomUUID();
  // Subscribed BEFORE the insert, so an answer faster than the subscription cannot be missed.
  const row = await commandRow(sb, 'tv_commands', `tv-${id}`, id, { id, op, args }, done, timeout(op),
    (message: string) => ({ done_at: 'now', result: { ok: false, error: message } }));
  const why = unfinished(op, row, done);
  if (why) console.error(`[tv] ${id} (${op}): ${why}`);
  return row;
}

/** What to report of a command still not finished when its time ran out, or null. One nobody claimed is
 *  sweepMissed's to report. */
export function unfinished(op: string, row: any, done: (row: any) => boolean): string | null {
  if (!row?.claimed_by || row.done_at === 'now' || done(row)) return null;
  return `${row.claimed_by} took it and ${row.done_at ? 'never said what it led to' : 'never answered'} in ${timeout(op) / 1000} s`;
}

/** What the sidebar's content view shows (the hub's tv_sidebar_content setting). */
export async function sidebarContent(): Promise<string> {
  const { data, error } = await getClient().from('app_settings').select('value').eq('key', 'tv_sidebar_content').maybeSingle();
  if (error) throw new Error(error.message);
  return String(data?.value ?? '');
}

const APP_NAMES = Object.fromEntries(Object.entries(APPS).map(([name, pkg]) => [pkg, name]));
const clock = (s: number) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(sec).padStart(2, '0')}`;
};

/** The play log (`played`): what played on the TV, newest first (tv_plays, written by the hub from the
 *  TV app's PlayWatcher; google-tv docs/WATCHING.md § The play log). Read straight from the table, so it
 *  answers with the TV off. */
export async function played(limit = 30): Promise<string> {
  const n = Math.max(1, Math.min(500, Math.round(limit)));
  const { data, error } = await getClient().from('tv_plays')
    .select('started_at,ended_at,package,title,artist,duration_s,watched_s,url,video_id').order('started_at', { ascending: false }).limit(n);
  if (error) throw new Error(error.message);
  if (!data?.length) return 'Nothing has been logged as playing on the TV yet.';
  const when = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return data.map((p: any) => [
    when.format(new Date(p.started_at)),
    APP_NAMES[p.package] || p.package,
    p.title || '(untitled)',
    p.artist || '',
    `watched ${clock(p.watched_s || 0)}${p.duration_s ? ` of ${clock(p.duration_s)}` : ''}${p.ended_at ? '' : ' (still on)'}`,
    p.video_id ? `video ${p.video_id}` : p.url || '',
  ].join(' | ')).join('\n');
}
