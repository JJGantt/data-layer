import { hubUrl } from './hub.js';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { getClient } from './client.js';
import { ValidationError } from './helpers.js';
import { BUCKET } from './images.js';
import { callerSessionId } from './caller.js';
import { machinesReady } from './desk.js';
import { describeShowing, type Showing } from './handoffFront.js';

// HANDOFFS — a session stuck on something only Jared can do hands him the screen it is stuck on.
//
// The session calls request_handoff with the screen (`target`) and a line saying what it needs. The
// agent on the machine that owns that screen (handoffAgent.ts) screenshots it and the hub pushes it to his
// phone (status-hub routes/handoffs.js). A Mac screen he works on the phone's live view of the whole Mac;
// the Pi's browser and the watch get the screenshot tap screen. The session sees when he pauses and
// closes the ask itself once the step is done; he can also press Done or Cancel on the watch or tap screen.
//
// NOTHING WAITS FOR HIM. The call returns as soon as the screenshot is up, and the session ends its turn.
// When it ends any way but by the session itself (Done, Cancel, a failure), the agent sends the session a follow-up saying
// how it ended (`endedMessage`, sent by handoffAgent.ts), and that message is what starts its next turn.
// A tool call held open until he finished was killed by Claude Code's 30-minute idle limit, left the
// handoff open with nobody waiting on it, and blocked the session for as long as he took. Only a caller
// with no session to wake (no HUB_SESSION_ID) still waits for the end.
//
// What he types goes from his device to the agent and is cleared once typed: it never reaches the
// session, which is told only how many times he typed.

export const TARGETS = ['mac-screen', 'mac-chrome', 'pi-browser'] as const;
export type Target = typeof TARGETS[number];

/** Backstop behind the realtime subscription: a channel can go deaf while reporting SUBSCRIBED. */
const BACKSTOP_MS = 2 * 60_000;

type Row = { id: string; status: string; taps: number; typed: number; error: string | null; seq: number; note?: string | null;
  updated_at?: string };

/** How long realtime gets to deliver a change it could see before the backstop calls the channel deaf. */
export const DELIVERY_GRACE_MS = 2_000;

/** What a backstop read that found the row already there means. `deaf` (an error) only when the change
 *  landed at least JOIN_SETTLE_MS after the channel was SUBSCRIBED and then went DELIVERY_GRACE_MS with no
 *  event. A change made before the channel settled is a `race` the backstop won (an occurrence). One made
 *  after it and still within the grace is `early`: its event may be in flight, so whether it arrives decides. */
export function backstopMiss(subscribedAt: number | null, updatedAt: string | undefined, now: number): 'deaf' | 'race' | 'early' {
  if (subscribedAt == null) return 'race';
  const changed = updatedAt ? Date.parse(updatedAt) : NaN;
  if (!Number.isFinite(changed)) return now - subscribedAt >= DELIVERY_GRACE_MS ? 'deaf' : 'race';
  // Realtime never replays a change made before the channel listened, and its listener is still settling
  // just after SUBSCRIBED: a change in that window is the subscribe-time read's to catch, not a deaf channel.
  if (changed < subscribedAt + JOIN_SETTLE_MS) return 'race';
  return now - changed >= DELIVERY_GRACE_MS ? 'deaf' : 'early';
}
/** How long after SUBSCRIBED a change may still be missed by a healthy channel. */
export const JOIN_SETTLE_MS = 1_500;

const ended = (r: Row) => r.status === 'done' || r.status === 'cancelled' || r.status === 'failed';

async function read(id: string): Promise<Row> {
  const { data, error } = await getClient().from('handoffs').select('id,status,taps,typed,error,seq,note,updated_at').eq('id', id).single();
  if (error) throw new Error(`could not read handoff ${id}: ${error.message}`);
  return data as Row;
}

let watches = 0;

/** `inserted` is given when the watch starts before its row is written, and resolves once it is: the watch's own
 *  reads wait for it, so a row they do not find is one that is really missing. */
type WatchDeps = { sb?: any; read?: (id: string) => Promise<Row>; inserted?: Promise<unknown> };
export interface HandoffWatch {
  /** Resolves with the row once `done` says so. `backstopMs` is the read behind realtime; `signal` gives up the
   *  wait and rejects with its reason. A closed watch still answers, from the backstop alone. */
  wait(done: (r: Row) => boolean, backstopMs: number, signal?: AbortSignal): Promise<Row>;
  /** Whether its channel can still be relied on: not closed, errored, or caught deaf. */
  usable(): boolean;
  close(): void;
}

/** One realtime channel on a handoff's row, which any number of waits share, one after another or at once.
 *  Each watch has a channel of its own: the client hands back an open channel of the same name, and adding a
 *  listener to one already subscribed throws. `deps` stand in for the client and the row read in tests. */
export function watchHandoff(id: string, deps: WatchDeps = {}): HandoffWatch {
  const readRow = deps.read || read;
  const sb = deps.sb || getClient();
  const waiting = new Set<(r: Row) => void>();
  let last: Row | null = null;
  let closed = false;
  let deaf = false;
  let subscribedAt: number | null = null;
  let channelStatus = 'joining';
  let settle: ReturnType<typeof setTimeout> | undefined;
  let heard = -Infinity; // the newest updated_at realtime itself has delivered
  const late = new Set<() => void>(); // answers the backstop gave early, their events still due
  const missed = (r: Row) => {
    deaf = true;
    console.error(`[handoff] ${id} reached ${r.status} without its update arriving over realtime`);
  };
  const raced = (r: Row) =>
    console.warn(`[handoff] ${id} reached ${r.status} before realtime delivered it (channel ${channelStatus})`);
  /** The backstop answered before the change's event could be called late: the event arriving within the grace
   *  is a healthy channel and reports nothing; none is a deaf one. A watch closed, or a channel dropped, before
   *  that is known leaves an occurrence. */
  const expectEvent = (r: Row) => {
    const changed = Date.parse(r.updated_at!);
    const since = subscribedAt;
    const settleUp = () => {
      clearTimeout(timer);
      late.delete(settleUp);
      if (heard >= changed) return;
      if (!closed && subscribedAt === since) missed(r); else raced(r);
    };
    const timer = setTimeout(settleUp, Math.max(0, changed + DELIVERY_GRACE_MS - Date.now()));
    late.add(settleUp);
  };
  const saw = (r: Row) => {
    // A read answered late never replaces a newer row.
    if (!last || (r.seq || 0) >= (last.seq || 0)) last = r;
    for (const w of [...waiting]) w(r);
  };
  const ch = sb.channel(`handoff-${id}-${++watches}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'handoffs', filter: `id=eq.${id}` },
      (p: any) => {
        if (closed) return;
        heard = Math.max(heard, Date.parse(p.new.updated_at) || -Infinity);
        saw(p.new);
      })
    .subscribe((status: string) => {
      if (closed) return;
      channelStatus = status;
      // Read once subscribed, so an end that landed before the channel was up is not missed, and again
      // once the listener has settled: a change in the first JOIN_SETTLE_MS after SUBSCRIBED comes after
      // the first read and is not delivered by realtime, and left to the backstop it is a race every time.
      // A rejoin starts the same window again.
      if (status !== 'SUBSCRIBED') { subscribedAt = null; return; }
      subscribedAt = Date.now();
      const check = (when: string) => (deps.inserted ? deps.inserted.then(() => (closed ? null : readRow(id))) : readRow(id))
        .then((r) => { if (r && !closed) saw(r); })
        .catch((e) => { if (!closed) console.warn(`[handoff] read ${when} failed (backstop retries): ${e.message}`); });
      check('on subscribe');
      clearTimeout(settle);
      settle = setTimeout(() => check('after settle'), JOIN_SETTLE_MS);
    });
  return {
    wait: (done, backstopMs, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (last && done(last)) return resolve(last);
      const stop = () => { waiting.delete(see); clearInterval(backstop); signal?.removeEventListener('abort', giveUp); };
      const see = (r: Row) => { if (done(r)) { stop(); resolve(r); } };
      const giveUp = () => { stop(); reject(signal!.reason); };
      const backstop = setInterval(() => {
        readRow(id).then((r) => {
          if (!waiting.has(see) || !done(r)) return;
          const miss = backstopMiss(subscribedAt, r.updated_at, Date.now());
          if (miss === 'deaf') missed(r);
          else if (miss === 'race') raced(r);
          else expectEvent(r);
          see(r);
        }).catch((e) => { if (waiting.has(see)) console.error(`[handoff] backstop read failed: ${e.message}`); });
      }, backstopMs);
      waiting.add(see);
      signal?.addEventListener('abort', giveUp, { once: true });
    }),
    usable: () => !closed && !deaf && (channelStatus === 'joining' || channelStatus === 'SUBSCRIBED'),
    close: () => {
      if (closed) return;
      closed = true;
      for (const settleUp of [...late]) settleUp();
      subscribedAt = null;
      channelStatus = 'closed';
      clearTimeout(settle);
      sb.removeChannel(ch);
    },
  };
}

/** One wait on a handoff, with a channel for just that wait. */
export function until(id: string, done: (r: Row) => boolean, backstopMs = BACKSTOP_MS,
  signal?: AbortSignal, deps: WatchDeps = {}): Promise<Row> {
  const w = watchHandoff(id, deps);
  return w.wait(done, backstopMs, signal).finally(() => w.close());
}

/** How long a drive's channel is kept with no step waiting on it. The next step opens another. */
export const DRIVE_WATCH_IDLE_MS = 10 * 60_000;
type Drive = { w: HandoffWatch; idle?: ReturnType<typeof setTimeout>; steps: number };
const drives = new Map<string, Drive>();

/** Starts the drive's channel, or keeps the one it has. Called before a step is sent, so the channel is
 *  listening (or at least joining) by the time the step is answered. One channel serves the whole drive: a channel
 *  per step puts every step inside its join window, where realtime delivers nothing. */
export function watchDrive(id: string, deps: WatchDeps = {}): Drive {
  const have = drives.get(id);
  if (have?.w.usable()) return have;
  if (have) dropDrive(id);
  const d: Drive = { w: watchHandoff(id, deps), steps: 0 };
  drives.set(id, d);
  idleDrive(id, d);
  return d;
}

function idleDrive(id: string, d: Drive): void {
  clearTimeout(d.idle);
  d.idle = setTimeout(() => { if (!d.steps && drives.get(id) === d) dropDrive(id); }, DRIVE_WATCH_IDLE_MS);
  d.idle.unref?.();
}

/** Closes a drive's channel: the drive ended, or its channel is no use. */
export function dropDrive(id: string): void {
  const d = drives.get(id);
  if (!d) return;
  drives.delete(id);
  clearTimeout(d.idle);
  d.w.close();
}

/** Waits for one drive step's answer on the drive's channel, which stays open for the next step unless the
 *  drive ended. */
export async function driveStep(id: string, done: (r: Row) => boolean, signal?: AbortSignal,
  backstopMs = DRIVE_BACKSTOP_MS, deps: WatchDeps = {}): Promise<Row> {
  const d = watchDrive(id, deps);
  d.steps++;
  try {
    const r = await d.w.wait(done, backstopMs, signal);
    if (ended(r) && drives.get(id) === d) dropDrive(id);
    return r;
  } finally {
    d.steps--;
    if (drives.get(id) === d) idleDrive(id, d);
  }
}

export interface Framing {
  /** mac-screen: the app whose front window is shown (its owner name, as `hands windows` lists it). Optional
   *  only for a system dialog (a permission prompt, a password sheet), which is found by itself. */
  app?: string;
  /** The part of the screen (Mac) or page (browser) that matters, as fractions: a sign-in dialog, not the whole screen. */
  region?: { x: number; y: number; w: number; h: number };
  /** pi-browser: the element to show (plus a margin), followed as the page changes. */
  selector?: string;
  /** mac-chrome: the tab to put in front, by its Claude in Chrome tab id. */
  tab?: string;
  /** The outcome that ends his step, in plain words ('the Walmart account page shows "Hi, Jared"'). The
   *  agent checks it each time his input pauses and wakes the session only once it shows (handoffOutcome.ts). */
  done_when?: string;
  /** Part of the address the page reaches when the step is done ('/checkout/thank-you'), checked
   *  without a model on the browser targets. */
  done_url?: string;
}

/** Why a handoff's outcome is refused, or null when one is given. */
export function outcomeError(f: Framing): string | null {
  if ((f.done_when || '').trim()) return null;
  return 'Not handed over: give `done_when`, the visible end state that means his step is done '
    + '(\'Walmart shows "Hi, Jared" in the header\', \'the order confirmation page\'), and `done_url` too when the page '
    + 'reaches a known address. You are woken only once that outcome shows, or when the handoff ends.';
}

/** Why a handoff's framing is refused, or null when it is fine. A Mac handoff needs none: his phone shows
 *  the whole screen live, and a `region` only frames the watch's picture. On the Pi's browser, whose phone
 *  view is a screenshot, the step is named by a `region` or a `selector`. */
export function framingError(target: string, f: Framing): string | null {
  const reg = f.region;
  if (reg && ![reg.x, reg.y, reg.w, reg.h].every((v) => typeof v === 'number' && v >= 0 && v <= 1)) {
    return 'region is {x, y, w, h}, each a fraction 0-1 of the screen (Mac) or page (browser)';
  }
  if (reg && (reg.w <= 0 || reg.h <= 0)) return 'region needs a width and height above 0';
  if (reg || f.selector || target !== 'pi-browser') return null;
  return 'Not handed over: give `region` or `selector` '
    + 'framing only the part his step is in, judged from a screenshot you just took. Before that, do every step '
    + 'you can yourself (navigate to the page, fill what you know, click through to the step only he can do) '
    + 'so the screen already shows his step.';
}

export async function requestHandoff(target: string, note: string, f: Framing = {}): Promise<{ text: string; png?: Buffer | null }> {
  if (!(TARGETS as readonly string[]).includes(target)) {
    throw new ValidationError(`target must be one of ${TARGETS.join(', ')}`);
  }
  const bad = framingError(target, f) || outcomeError(f);
  if (bad) throw new ValidationError(bad);
  if (f.tab && target !== 'mac-chrome') throw new ValidationError('`tab` is for mac-chrome: a Claude in Chrome tab id');
  const outcome = { done_when: (f.done_when || '').trim().slice(0, 500) || null, done_url: (f.done_url || '').trim().slice(0, 300) || null };
  const reg = f.region;
  await refuseIfGone(target);
  const sid = callerSessionId();
  // A screen this session is already driving (drive_screen) is handed over in place: the same row becomes
  // his, with this note and framing, so his phone shows one handoff for one screen rather than a second
  // copy of it. A refresh takes the screenshot again with the new framing.
  if (sid) await supersede(sid);
  const drivenId = sid ? await drivenScreen(sid, target, f.app || null) : null;
  if (drivenId) {
    const busy = await screenBusy(target);
    const { data: h, error } = await getClient().from('handoffs')
      .update({ driver: null, ...(busy ? { status: 'queued' } : {}), note: note.slice(0, 300), region: reg || null, selector: f.selector || null, tab: f.tab || null, ...outcome,
        updated_at: new Date().toISOString() })
      .eq('id', drivenId).eq('driver', 'session').in('status', ['new', 'open']).select('id,target,seq').maybeSingle();
    if (error) console.error(`[handoff] could not hand over driven screen ${drivenId}: ${error.message}`);
    if (h && busy) return { text: QUEUED(h.id) };
    if (h) {
      const { error: ins } = await getClient().from('handoff_actions')
        .insert({ handoff: h.id, target: h.target, seq: h.seq, full: true, source: 'session', kind: 'refresh' });
      if (ins) throw new Error(`the screen you were driving was made his, but its refresh failed: ${ins.message}`);
      const r = await within((sig) => until(h.id, (x) => (x.seq || 0) > h.seq || ended(x), DRIVE_BACKSTOP_MS, sig), 'putting it up', target);
      return ended(r) ? { text: endedMessage(r) } : up(h.id, target);
    }
    // It ended between the read and the update: a new handoff follows.
  }
  const { data, error } = await getClient().from('handoffs')
    .insert({ target, note: note.slice(0, 300), session: sid || null,
      app: f.app || null, region: reg || null, selector: f.selector || null, tab: f.tab || null, ...outcome })
    .select('id').single();
  if (error) throw new Error(`could not open the handoff: ${error.message}`);
  if (!sid) return { text: endedMessage(await until(data.id, ended)) };
  // Up on his phone (or failed before it got there): that is all the session waits for.
  let r: Row;
  try {
    r = await within((sig) => until(data.id, (x) => x.status !== 'new', BACKSTOP_MS, sig), 'handing it to Jared', target);
  } catch (e) {
    await endUnanswered(data.id, (e as Error).message);
    throw e;
  }
  if (ended(r)) return { text: endedMessage(r) };
  if (r.status === 'queued') return { text: QUEUED(data.id) };
  return up(data.id, target);
}

/** What the session is told once its ask is up: what is really in front, with the picture of it, so a session
 *  whose page is behind another tab sees that now rather than Jared finding it later. */
async function up(id: string, target: string): Promise<{ text: string; png: Buffer | null }> {
  const s = await shot(id);
  const { data, error } = await getClient().from('handoffs').select('showing').eq('id', id).single();
  if (error) console.error(`[handoff] could not read what ${id} is showing: ${error.message}`);
  return { text: upMessage(id, target, data?.showing), png: s.png };
}

export function upMessage(id: string, target: string, showing?: Showing | null): string {
  const mac = target.startsWith('mac-');
  return (mac ? `In front on the Mac's screen now (handoff ${id}): ${describeShowing(showing)}. ` : `Open to Jared on the Pi's browser (handoff ${id}). `)
    + 'The screenshot is what he will see: if it is not his step, put that right and ask again before you reply. '
    + `${linkLine(id, mac)} End your turn now and do not wait for it: once the outcome you named shows, `
    + `and when it ends, a message starting "[Handoff ${id}]" arrives and starts your next turn.`;
}

/**
 * A session waits on one thing from Jared at a time, so a new ask (or driving that screen again) retires
 * every earlier one still open: he answered it some other way (at the Mac itself, most often) or the session
 * moved on, and left open it sits on his phone until it expires. Ended silently, since the session asking
 * again already knows. `target` narrows it to the asks on one screen.
 */
async function supersede(session: string, target?: string): Promise<void> {
  const why = 'superseded: the session asked again';
  let q = getClient().from('handoffs').select('id,target,seq,status').eq('session', session).is('driver', null)
    .in('status', ['new', 'queued', 'open']);
  if (target) q = q.eq('target', target);
  const { data, error } = await q;
  if (error) { console.error(`[handoff] could not read session ${session}'s earlier handoffs: ${error.message}`); return; }
  for (const h of data || []) {
    // An open one ends through its agent, which is what opens the next queued handoff on that screen; a
    // cancel from the session is not reported back to it. One not on screen yet is simply ended.
    const { error: e } = h.status === 'open'
      ? await getClient().from('handoff_actions').insert({ handoff: h.id, target: h.target, seq: h.seq, source: 'session', kind: 'cancel', text: why })
      : await getClient().from('handoffs').update({ status: 'cancelled', error: why, updated_at: new Date().toISOString() })
        .eq('id', h.id).in('status', ['new', 'queued']);
    if (e) console.error(`[handoff] could not retire handoff ${h.id}: ${e.message}`);
  }
}

/** Whether another ask is open on the same physical screen (both Mac targets are the Mac's display). */
async function screenBusy(target: string): Promise<boolean> {
  const same = target.startsWith('mac-') ? ['mac-screen', 'mac-chrome'] : [target];
  const { data, error } = await getClient().from('handoffs').select('id').is('driver', null).eq('status', 'open').in('target', same).limit(1);
  if (error) { console.error(`[handoff] could not read the open handoffs on ${target}: ${error.message}`); return false; }
  return !!data?.length;
}

/** The step's own address, and how to speak of it. On the Mac, opening it is what brings the thing to the front again
 *  (handoffAgent.ts `showAsk`), so what a session says is true whenever he gets to it. */
export const linkLine = (id: string, mac = true): string => `ALWAYS put this link in your reply: [Go to the screen](${hubUrl()}/handoff/${id}). `
  + (mac ? 'It opens the live view of the Mac and puts this back in front if anything else has come up since. Say what is on the Mac\'s screen and what he does there. ' : '')
  + 'Never say you handed him a screen, or that something is "on your phone" or in "the notification": nothing was sent there but a link.';

const QUEUED = (id: string) => `Not in front yet (handoff ${id}): he is working on another session's step on that screen. It comes to the front when `
  + `that one ends, or as soon as he opens its link. ${linkLine(id)} End your turn now and do not wait for it: a message starting "[Handoff ${id}]" arrives when he finishes.`;

/** The newest screen this session is driving on that target (and app), still open, or null. */
async function drivenScreen(session: string, target: string, app: string | null): Promise<string | null> {
  let q = getClient().from('handoffs').select('id').eq('session', session).eq('driver', 'session')
    .eq('target', target).in('status', ['new', 'open']);
  q = app ? q.eq('app', app) : q.is('app', null);
  const { data, error } = await q.order('created_at', { ascending: false }).limit(1);
  if (error) { console.error(`[handoff] could not look for a screen this session drives: ${error.message}`); return null; }
  return data?.[0]?.id || null;
}

/** How a handoff ended, as the session is told it: the follow-up the agent sends, or the reply to a waiting call. */
export function endedMessage(r: Row & { note?: string | null }): string {
  const did = `${r.taps} tap${r.taps === 1 ? '' : 's'}${r.typed ? `, typed ${r.typed} time${r.typed === 1 ? '' : 's'}` : ''}`;
  const what = r.note ? ` ("${r.note}")` : '';
  if (r.status === 'done') return `[Handoff ${r.id}] Jared finished${what} (${did}). Look at the screen again to see where it stands, then carry on.`;
  if (r.status === 'cancelled') return `[Handoff ${r.id}] Jared cancelled the handoff${what} (${did}). Do not ask again unless he says to.`;
  return `[Handoff ${r.id}] The handoff failed${what}: ${r.error || 'no reason given'} (${did}).`;
}

/** Sent to the asking session when his input on an open ask goes quiet and the check of its outcome
 *  (handoffOutcome.ts `pauseVerdict`) says to look: the outcome shows (`seen`), or it could not be checked. */
export function activityMessage(r: { id: string; taps: number; typed: number; note?: string | null },
  check?: { how: string; why: string }): string {
  const did = `${r.taps} tap${r.taps === 1 ? '' : 's'}${r.typed ? `, typed ${r.typed} time${r.typed === 1 ? '' : 's'}` : ''}`;
  const what = r.note ? ` ("${r.note}")` : '';
  const seen = check && (check.how === 'url' || check.how === 'judge')
    ? `the outcome you named looks reached (${check.why}). `
    : check && check.how !== 'no outcome' ? `the outcome you named could not be checked (${check.why}). ` : '';
  return `[Handoff ${r.id}] Jared has been working the handoff${what} and has paused (${did} so far); it is still open, and ${seen}` +
    `Look at the screen now (drive_screen look with this id, or your Chrome tools on his Chrome). If the step is done, ` +
    `end the handoff yourself with drive_screen close and this id and carry on; never ask him to press Done or to tell you. ` +
    `If it is not done yet, end your turn without replying: another message comes when the outcome shows or the handoff ends.`;
}

/** How long an ask to Jared (not a session's own drive) waits with no activity (being opened, a tap, typing,
 *  screen-share input) before it ends by itself, open or queued. A step left that long is one he did another way
 *  or is done with; the session is not woken to hear it (handoffAgent `expireAsk`). */
export const ASK_EXPIRE_MS = Number(process.env.HANDOFF_ASK_EXPIRE_MS || 3 * 60 * 60_000);
export const ASK_EXPIRED_ERROR = `expired: untouched for ${Math.round(ASK_EXPIRE_MS / 3_600_000)} h`;

/** Whether an ask has expired: still waiting (open or queued), not a drive, and nothing done on it for ASK_EXPIRE_MS. */
export function askExpired(r: { status: string; driver?: string | null }, lastActivityMs: number, now = Date.now()): boolean {
  return !r.driver && (r.status === 'open' || r.status === 'queued') && now - lastActivityMs >= ASK_EXPIRE_MS;
}

// DRIVING A SCREEN — a session uses the same agents to work a screen itself, with nobody in the loop.
//
// The Mac's screen (a Terminal, his Chrome, any app) answers handoffs from every machine, Fly included,
// because the agent on the Mac listens to Supabase rather than to a port. drive_screen opens a handoff
// with driver 'session'. The hub still pushes it, so he sees a session working that screen and can watch,
// but the agent tells no session it ended: the session that drives it is the one that closes it. Each step waits for the agent's next screenshot
// and returns it, so the caller sees what its action did.

export type DriveOp = 'open' | 'look' | 'tap' | 'double_tap' | 'right_tap' | 'hover' | 'scroll' | 'drag' | 'type' | 'key' | 'close';
export const DRIVE_OPS: readonly DriveOp[] = ['open', 'look', 'tap', 'double_tap', 'right_tap', 'hover', 'scroll', 'drag', 'type', 'key', 'close'];

/** Named keys a session can press, beside any single letter, digit or punctuation mark. Each agent maps
 *  them to its own codes (hands.swift on the Mac, the DevTools key table on the Pi). */
export const NAMED_KEYS = ['enter', 'tab', 'backspace', 'delete', 'escape', 'space', 'up', 'down', 'left', 'right',
  'pageup', 'pagedown', 'home', 'end', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'] as const;
export const MODIFIERS = ['cmd', 'ctrl', 'option', 'shift'] as const;
const MOD_ALIASES: Record<string, (typeof MODIFIERS)[number]> = { cmd: 'cmd', command: 'cmd', meta: 'cmd', ctrl: 'ctrl', control: 'ctrl',
  option: 'option', opt: 'option', alt: 'option', shift: 'shift' };
const KEY_ALIASES: Record<string, string> = { return: 'enter', esc: 'escape', del: 'delete', 'page_up': 'pageup', 'page_down': 'pagedown',
  arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right' };
const PUNCTUATION = "`-=[]\\;',./";

/** A key as written by a caller ('enter', 'down', 'cmd+a', 'cmd+shift+z', 'ctrl+pagedown') in its one form:
 *  the modifiers in a fixed order, then the key, joined by '+'. Throws ValidationError for anything else, so
 *  what reaches an agent is always something it can press. */
export function normalizeKey(raw: string): string {
  const parts = String(raw || '').trim().toLowerCase().split('+').map((p) => p.trim());
  // 'cmd++' (the plus key) splits into a trailing empty pair; '=' is the key it is on.
  if (parts.length > 1 && parts[parts.length - 1] === '' && parts[parts.length - 2] === '') parts.splice(-2, 2, '=');
  const last = parts.pop() || '';
  const key = KEY_ALIASES[last] || last;
  const isKey = (NAMED_KEYS as readonly string[]).includes(key) || /^[a-z0-9]$/.test(key) || (key.length === 1 && PUNCTUATION.includes(key));
  if (!isKey) throw new ValidationError(`unknown key '${last}' in '${raw}': use one of ${NAMED_KEYS.join(', ')}, or a single letter, digit or punctuation mark`);
  const mods = new Set<string>();
  for (const p of parts) {
    const m = MOD_ALIASES[p];
    if (!m) throw new ValidationError(`unknown modifier '${p}' in '${raw}': use ${MODIFIERS.join(', ')}, joined with + ('cmd+a', 'cmd+shift+z')`);
    mods.add(m);
  }
  return [...MODIFIERS.filter((m) => mods.has(m)), key].join('+');
}

export const SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
/** How far one scroll goes when `amount` is not given: most of a screen, so a line or two stays in view. */
export const DEFAULT_SCROLL = 0.8;

/** How long a step may take before the caller is told the agent did not answer. */
const STEP_MS = 30_000;
/** A screenshot that changed nothing still arrives; this is only the read behind realtime. */
const DRIVE_BACKSTOP_MS = 3_000;

export interface Shot { id: string; seq: number; status: string; error: string | null; width: number;
  height: number; idle_s: number | null; png: Buffer | null;
  /** Set when the agent refused the step (the screen changed under a tap): it was NOT done. */
  dropped?: string; }

const isFraction = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1;

/** The handoff_actions fields for one step that acts on the screen: `kind`, the point (`x`, `y`, fractions of
 *  the latest screenshot), `key`, `text`, and `params` for the rest — a tap's button, click count and held
 *  modifiers; a scroll's direction and how far, as a fraction of the screen; a drag's end point. */
export function actionRow(op: DriveOp, a: { x?: number; y?: number; x2?: number; y2?: number; direction?: string; amount?: number;
  modifiers?: string[]; text?: string; key?: string }): Record<string, unknown> {
  const point = (what: string) => {
    if (![a.x, a.y].every(isFraction)) throw new ValidationError(`${what} needs \`x\` and \`y\`, fractions 0-1 of the latest screenshot`);
    return { x: a.x, y: a.y };
  };
  if (op === 'tap' || op === 'double_tap' || op === 'right_tap') {
    const mods = (a.modifiers || []).map((m) => {
      const n = MOD_ALIASES[String(m).toLowerCase()];
      if (!n) throw new ValidationError(`unknown modifier '${m}': use ${MODIFIERS.join(', ')}`);
      return n;
    });
    const params: Record<string, unknown> = {};
    if (op === 'double_tap') params.clicks = 2;
    if (op === 'right_tap') params.button = 'right';
    if (mods.length) params.modifiers = MODIFIERS.filter((m) => mods.includes(m));
    return { kind: 'tap', ...point(op), ...(Object.keys(params).length ? { params } : {}) };
  }
  if (op === 'hover') return { kind: 'hover', ...point('hover') };
  if (op === 'scroll') {
    const direction = a.direction || 'down';
    if (!(SCROLL_DIRECTIONS as readonly string[]).includes(direction)) throw new ValidationError(`direction must be one of ${SCROLL_DIRECTIONS.join(', ')}`);
    const amount = a.amount ?? DEFAULT_SCROLL;
    if (!(typeof amount === 'number' && amount > 0 && amount <= 20)) throw new ValidationError('amount is how far to scroll in screens (0.8 is most of one), above 0 and at most 20');
    // No point given: the middle of the screenshot, which is where the content usually is.
    const at = a.x == null && a.y == null ? { x: 0.5, y: 0.5 } : point('scroll');
    return { kind: 'scroll', ...at, params: { direction, amount } };
  }
  if (op === 'drag') {
    if (![a.x2, a.y2].every(isFraction)) throw new ValidationError('drag needs `x2` and `y2`, where to let go, fractions 0-1 of the latest screenshot');
    return { kind: 'drag', ...point('drag'), params: { x2: a.x2, y2: a.y2 } };
  }
  if (op === 'type') {
    if (!a.text) throw new ValidationError('type needs `text`');
    return { kind: 'text', text: a.text };
  }
  if (op === 'key') return { kind: 'key', key: normalizeKey(a.key || '') };
  throw new ValidationError(`op ${op} does not act on the screen`);
}

async function shot(id: string): Promise<Shot> {
  const { data: r, error } = await getClient().from('handoffs')
    .select('id,seq,status,error,full_image,width,height,idle_s').eq('id', id).single();
  if (error || !r) throw new Error(`could not read handoff ${id}: ${error?.message}`);
  let png: Buffer | null = null;
  if (r.full_image) {
    const { data, error: dl } = await getClient().storage.from(BUCKET).download(r.full_image);
    if (dl) throw new Error(`could not fetch screenshot ${r.full_image}: ${dl.message}`);
    png = Buffer.from(await data.arrayBuffer());
  }
  return { id: r.id, seq: r.seq || 0, status: r.status, error: r.error, width: r.width, height: r.height, idle_s: r.idle_s, png };
}

/** Where the agent serving `target` lives, for the timeout message: the Pi's browser is served by its data-http,
 * and his Chrome on the Mac holds the same signed-in accounts, so a session sent there instead can still finish. */
export function agentHint(target: string): string {
  return target === 'pi-browser'
    ? "is data-http running on the Pi? mac-chrome is signed in to the same accounts"
    : 'is the Mac awake?';
}

/** The `worker_presence` row the agent answering `target` beats (handoffAgent.ts `beat`). */
export const agentWorker = (target: string) => `handoff-${target}`;
export const AGENT_BEAT_MS = 30_000;
/** Three missed beats, as the desk heartbeats count it. */
export const AGENT_STALE_MS = 90_000;
/** Failed beats in a row that leave the row stale: from here the agent reads as gone, so it is an error. */
export const AGENT_BEAT_FAILS = AGENT_STALE_MS / AGENT_BEAT_MS;

/** How the `failed`th presence beat to fail in a row is reported: an occurrence (`warn`) while the next beat can
 * still heal it before the row goes stale, one `error` when it does go stale, then nothing more for that run. */
export function beatFailureLevel(failed: number): 'warn' | 'error' | null {
  if (failed < AGENT_BEAT_FAILS) return 'warn';
  return failed === AGENT_BEAT_FAILS ? 'error' : null;
}

/** The session-host beat of the machine whose agent serves `target` (desk.ts DESK_WORKER): its whole machine. */
export const hostWorker = (target: string) => (target === 'pi-browser' ? 'pi-desk' : 'desk');

/**
 * Whether an open on `target` should be refused at once because nothing can answer it. Two cases:
 * - The MACHINE serving it is not beating (`hostLastSeen` stale): the Mac asleep, the Pi off the network. An open
 *   there waits out its 30 s for nothing, since nothing wakes the machine, and reporting each such wait as an error
 *   raises a machine's sleep as an incident every time a session tries it. A missing host row keeps the wait.
 * - `pi-browser`'s own agent beat is stale (data-http stopped on a Pi that is up).
 * An agent whose beat is stale while its own machine beats keeps the wait on the Mac, so a broken Mac agent still
 * ends in the timeout error and reaches the responder. A missing agent row is not "gone" (an agent not yet running
 * this build has never beaten). The refusal is not reported as an error: a machine's absence reaches the responder
 * through its own heartbeats (or is a sleep it is marked to make).
 */
export function agentGone(target: string, lastSeen: string | null | undefined, now = Date.now(),
  hostLastSeen?: string | null): boolean {
  const stale = (t: string | null | undefined) => !!t && now - new Date(t).getTime() > AGENT_STALE_MS;
  const fresh = (t: string | null | undefined) => !!t && !stale(t);
  if (fresh(lastSeen)) return false;
  if (stale(hostLastSeen)) return true;
  return target === 'pi-browser' && stale(lastSeen);
}

/** The refusal an open gets when `agentGone`: which beat is stale, and where to go instead. */
export function goneMessage(target: string, lastSeen: string | null | undefined, hostLastSeen: string | null | undefined,
  now = Date.now()): string {
  const hostStale = !!hostLastSeen && now - new Date(hostLastSeen).getTime() > AGENT_STALE_MS;
  if (hostStale) {
    const machine = target === 'pi-browser' ? 'the Pi' : 'the Mac';
    const alt = target === 'pi-browser' ? ' mac-chrome is signed in to the same accounts.' : '';
    return `nothing is answering ${target}: ${machine} has not beaten since ${hostLastSeen} (asleep or off the network).${alt}`;
  }
  return `nothing is answering ${target}: its agent was last seen ${lastSeen} (${agentHint(target)})`;
}

/**
 * Why an open of a Terminal on the Mac's screen is refused, or null when it may go ahead. A Terminal there is a
 * visible window that takes focus in front of whoever is at the Mac, so it is never a session's shell: a session
 * that needs a shell on the Mac moves there (`transfer_session` to 'mac') and runs headless in tmux. Only when the
 * Mac cannot start a session (its host down or its login expired, the case renewing that login from Fly is) is a
 * Terminal on its screen the way in.
 */
export function terminalRefusal(target: string, app: string | undefined, macCanRunSessions: boolean): string | null {
  if (target !== 'mac-screen' || !/^(terminal|iterm2?)$/i.test((app || '').trim())) return null;
  if (!macCanRunSessions) return null;
  return "not opened: a Terminal on the Mac's screen takes over a visible window in front of Jared. For a shell on the Mac, "
    + "move this session there with transfer_session (machine 'mac'): it carries on headless in tmux with a real shell. "
    + 'A Terminal here is only for when the Mac cannot start a session (its host down or its login expired).';
}

/** How long the Mac must have had no keyboard or mouse input before a session may drive it. */
export const MAC_IN_USE_S = 300;

/**
 * Why a session's drive of a Mac screen is refused at open, or null when it may go ahead. A session does not drive
 * the Mac on its own initiative while Jared is using it: its clicks and typing would land in his own work. `idle_s`
 * null means the idle time could not be read, which is refused too. `requested` means he asked for this very thing
 * on his screen (put a movie up, move a window): then it goes ahead at once, whatever his last input, because
 * what he wants is to KNOW his screen is being driven (the banner and the push say so), not to be made to wait.
 */
export function inUseRefusal(idle_s: number | null, requested = false): string | null {
  if (requested) return null;
  if (idle_s != null && idle_s >= MAC_IN_USE_S) return null;
  return idle_s == null
    ? 'not opened: could not tell whether Jared is using the Mac, and a session never drives it while he might be.'
    : `not opened: Jared used the Mac ${idle_s}s ago, and a session never drives it while he is using it `
      + `(it waits for ${MAC_IN_USE_S / 60} minutes untouched). If he asked for this on his screen, open again with \`requested: true\`; `
      + 'if he has to do the step, use request_handoff.';
}

/** How far apart two readings of the same last input may land (the reading is a duration, turned into a moment). */
export const SAME_INPUT_MS = 500;

/**
 * How long since JARED last used the Mac. macOS keeps one idle clock and it restarts on input a session posts too,
 * so after a session's click the clock alone says he is there, and the session's next open would be refused for
 * its own click. `own` runs an action that posts a session's input and remembers the moment the clock then shows;
 * while the last input is still that moment, the answer is his last input as read just before the action. Anything
 * newer is his. Actions run one at a time, or one's reading would take another's input for his. `clock` answers the
 * seconds since any input, null when unreadable, and an unreadable clock never makes him look away.
 */
export class HisInput {
  private ours: number | null = null;   // the moment of the last input known to be a session's
  private his: number | null = null;    // the moment of his last input, as last seen
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private clock: () => Promise<number | null>, private now: () => number = Date.now) {}

  private async last(): Promise<number | null> {
    const s = await this.clock();
    return s == null ? null : this.now() - s * 1000;
  }

  private async look(): Promise<number | null> {
    const at = await this.last();
    if (at == null) return null;
    const isOurs = this.ours != null && Math.abs(at - this.ours) <= SAME_INPUT_MS;
    if (!isOurs || this.his == null) this.his = at;
    return this.his;
  }

  private queued<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});   // the caller gets the failure; the next one in line still runs
    return p;
  }

  /** Whole seconds since his last input, or null when the clock cannot be read. */
  idle(): Promise<number | null> {
    return this.queued(async () => {
      const at = await this.look();
      return at == null ? null : Math.max(0, Math.floor((this.now() - at) / 1000));
    });
  }

  /** Run an action that posts a session's input. One that posted nothing changes nothing. */
  own<T>(act: () => Promise<T>): Promise<T> {
    return this.queued(async () => {
      await this.look();
      const start = this.now();
      try { return await act(); } finally {
        const at = await this.last();
        if (at != null && at >= start - 50) this.ours = at;
      }
    });
  }
}

/** The words on the banner the Mac shows for as long as a session drives it (hands/banner.swift). */
export function bannerText(note: string): string {
  return `Claude is driving this Mac: ${(note || 'a session').replace(/\s+/g, ' ').trim().slice(0, 90)}`;
}

/** The update ending a drive whose open no agent answered: failed, and claimed so the sweep skips it. */
export function unansweredOpenEnd(error: string, host: string, now = new Date()) {
  return { status: 'failed', error, claimed_by: `${host}:unanswered`, updated_at: now.toISOString() };
}

/** Throws when nothing can answer `target` now (`agentGone`), before anything is opened there. */
async function refuseIfGone(target: string): Promise<void> {
  const { data, error } = await getClient().from('worker_presence')
    .select('worker,last_seen').in('worker', [agentWorker(target), hostWorker(target)]);
  if (error) console.error(`[handoff] could not read the ${target} agent's presence: ${error.message}`);
  const seen = (w: string) => data?.find((r) => r.worker === w)?.last_seen ?? null;
  const agentSeen = seen(agentWorker(target)), hostSeen = seen(hostWorker(target));
  if (agentGone(target, agentSeen, Date.now(), hostSeen)) throw new ValidationError(goneMessage(target, agentSeen, hostSeen));
}

/** End a handoff no agent answered. Claiming it as well is what keeps the never-claimed sweep
 *  (realtime.ts sweepMissed, which reads only claimed_by) from reporting this same miss a second time. */
export async function endUnanswered(id: string, why: string, sb = getClient()): Promise<void> {
  const { data, error } = await sb.from('handoffs').update(unansweredOpenEnd(why, hostname()))
    .eq('id', id).eq('status', 'new').is('claimed_by', null).select('id');
  // An agent claimed it but never answered: end it without taking its claim.
  const { error: late } = data?.length || error ? { error: null } : await sb.from('handoffs')
    .update({ status: 'failed', error: why, updated_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'new');
  if (error || late) console.error(`[handoff] could not end unanswered handoff ${id}: ${(error || late)!.message}`);
}

/** Change a handoff only while it is still going, answering whether it was: a screenshot or a failure that lands
 *  after it ended (closed, cancelled, expired while the picture was being taken) must not reopen or relabel it. */
export async function updateLive(id: string, fields: Record<string, unknown>, sb = getClient()): Promise<boolean> {
  const { data, error } = await sb.from('handoffs').update({ ...fields, updated_at: new Date().toISOString() })
    .eq('id', id).in('status', ['new', 'queued', 'open']).select('id');
  if (error) throw new Error(error.message);
  return !!data?.length;
}

/** `wait`, given up after STEP_MS: the signal closes what it opened (its channel), and the step fails. */
function within<T>(wait: (signal: AbortSignal) => Promise<T>, what: string, target: string): Promise<T> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(new Error(`${what}: no answer from the screen's agent in ${STEP_MS / 1000}s (${agentHint(target)})`)), STEP_MS);
  return wait(ac.signal).finally(() => clearTimeout(t));
}

/**
 * Whether the calling session may look at or close a handoff it gave him. Ownership is by CONVERSATION, not by
 * desk row: a resume, an eviction or a transfer gives the same conversation a new `HUB_SESSION_ID`, and an ask
 * raised under the old one must stay closable by the session that raised it, or it waits on his phone for a
 * step already done. `rows` are the desk_sessions rows of the handoff's session and the caller.
 */
export function ownsHandoff(op: string, handoffSession: string | null | undefined, callerSession: string | undefined,
  rows: { id: string; claude_session_id: string | null }[]): boolean {
  if (op !== 'close' && op !== 'look') return false;
  if (!handoffSession || !callerSession) return false;
  if (handoffSession === callerSession) return true;
  const conv = (id: string) => rows.find((r) => r.id === id)?.claude_session_id || null;
  const a = conv(handoffSession), b = conv(callerSession);
  return !!a && a === b;
}

/**
 * A drive no agent ever claimed (`new`: the agent's realtime was deaf, or its machine was down when it was opened)
 * has no agent to carry a close, which would wait out the backstop and fail. It is ended on the row itself, as
 * supersede ends one not on screen yet.
 */
export const closesOnTheRow = (op: string, status: string): boolean => op === 'close' && status === 'new';

/** Whether the screen's agent would refuse `op` on a handoff in `status` without a new screenshot: it acts only on
 *  an open handoff, and on a queued one only to end it (handoffAgent.ts `act`). Sent anyway, the call would wait
 *  for a screenshot that never comes and time out blaming the machine. */
export const queuedRefuses = (op: string, status: string): boolean => status === 'queued' && op !== 'close';

export async function driveScreen(op: DriveOp, a: { id?: string; target?: string; app?: string; x?: number; y?: number;
  x2?: number; y2?: number; direction?: string; amount?: number; modifiers?: string[]; text?: string; key?: string; note?: string; requested?: boolean }): Promise<Shot> {
  if (!(DRIVE_OPS as readonly string[]).includes(op)) throw new ValidationError(`op must be one of ${DRIVE_OPS.join(', ')}`);
  if (op === 'open') {
    const target = a.target || '';
    if (!(TARGETS as readonly string[]).includes(target)) throw new ValidationError(`target must be one of ${TARGETS.join(', ')}`);
    if (target === 'mac-screen' && !a.app) throw new ValidationError('mac-screen needs `app`: the app to bring to the front (its owner name, e.g. Finder)');
    if (terminalRefusal(target, a.app, true)) {
      const refusal = terminalRefusal(target, a.app, (await machinesReady()).mac.ok);
      if (refusal) throw new ValidationError(refusal);
    }
    await refuseIfGone(target);
    const sid = callerSessionId();
    if (sid) await supersede(sid, target);
    // The id is chosen here so the drive's channel is joining before the agent can answer. The channel can be up
    // before the insert lands, so its reads wait for the row.
    const id = randomUUID();
    let inserted!: () => void;
    watchDrive(id, { inserted: new Promise<void>((done) => { inserted = done; }) });
    const { data, error } = await getClient().from('handoffs').insert({ id, target, app: a.app || null, driver: 'session',
      note: (a.note || 'Driven by a session').slice(0, 300), session: sid || null, requested: !!a.requested }).select('id').single();
    if (error) { dropDrive(id); throw new Error(`could not open the screen: ${error.message}`); }
    inserted();
    let r;
    try {
      r = await within((sig) => driveStep(data.id, (x) => x.status !== 'new', sig), 'open', target);
    } catch (e) {
      dropDrive(data.id);
      await endUnanswered(data.id, (e as Error).message);
      throw e;
    }
    if (r.status === 'failed') throw openFailure(String(r.error || ''));
    return shot(data.id);
  }
  if (!a.id) throw new ValidationError('`id` is required: the handoff id that open returned');
  const { data: h, error } = await getClient().from('handoffs').select('id,target,seq,status,driver,session').eq('id', a.id).single();
  if (error || !h) throw new ValidationError(`no handoff ${a.id}`);
  // A handoff this session gave him can be looked at and ended by it too: when the session can see the step
  // is done (a file written, a page moved on), it closes the handoff rather than asking him to press Done.
  const sid = callerSessionId();
  let rows: { id: string; claude_session_id: string | null }[] = [];
  if ((op === 'close' || op === 'look') && h.session && sid && h.session !== sid) {
    const { data, error: rerr } = await getClient().from('desk_sessions').select('id,claude_session_id').in('id', [h.session, sid]);
    if (rerr) console.error(`[handoff] reading the sessions of ${h.id}: ${rerr.message}`);
    rows = data || [];
  }
  const ownHandoff = ownsHandoff(op, h.session, sid ?? undefined, rows);
  if (h.driver !== 'session' && !ownHandoff) throw new ValidationError(`handoff ${a.id} was handed to Jared; drive only a screen you opened with drive_screen`);
  if (['done', 'cancelled', 'failed'].includes(h.status)) throw new ValidationError(`handoff ${a.id} has already ended (${h.status}); open a new one`);
  if (queuedRefuses(op, h.status)) {
    throw new ValidationError(`handoff ${a.id} is queued behind another handoff on that screen, which he is working on; it has no screen to ${op} until that one ends and it opens`);
  }
  if (closesOnTheRow(op, h.status)) {
    const { data: gone, error: uerr } = await getClient().from('handoffs')
      .update({ status: 'cancelled', error: 'closed before any agent claimed it', updated_at: new Date().toISOString() })
      .eq('id', h.id).eq('status', 'new').select('id');
    if (uerr) throw new Error(`could not close ${h.id}: ${uerr.message}`);
    if (gone?.length) return { ...(await shot(h.id)), png: null };
    // claimed in the meantime: an agent has it now, so the close goes through it as usual
  }
  const row: Record<string, unknown> = { handoff: h.id, target: h.target, seq: h.seq, full: true, source: 'session' };
  if (op === 'close') row.kind = 'done';
  else if (op === 'look') row.kind = 'refresh';
  else Object.assign(row, actionRow(op, a));
  watchDrive(h.id);
  const { data: act, error: ins } = await getClient().from('handoff_actions').insert(row).select('id').single();
  if (ins) throw new Error(`could not send the ${op}: ${ins.message}`);
  const r = await within((sig) => driveStep(h.id, (x) => (x.seq || 0) > h.seq || ended(x), sig), op, h.target);
  if (op === 'close') { dropDrive(h.id); return { ...(await shot(h.id)), png: null }; }
  if (r.status === 'failed') throw new Error(`the screen failed: ${r.error}`);
  // A new screenshot arrives whether the step was done or refused; only the action row says which.
  const { data: done } = await getClient().from('handoff_actions').select('error').eq('id', act.id).single();
  const s = await shot(h.id);
  return done?.error ? { ...s, dropped: done.error } : s;
}

/** What a session is told when it asks for the Mac's screen while the Mac is locked. Nothing of his session can be
 *  captured then (screencapture of a region fails, a whole-screen capture is black) and no input reaches it, so the
 *  handoff or drive cannot run until he unlocks it at the Mac. */
export const MAC_LOCKED = 'the Mac is locked: its screen cannot be shown or worked until it is unlocked at the Mac';

/** Whether `ioreg -n Root -d1` output says the console session is locked. */
export function screenLocked(ioregRoot: string): boolean {
  return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(ioregRoot);
}

/** An ask naming a Chrome tab that is not there. */
export const NO_SUCH_TAB = 'his Chrome has no tab';
/** Whether a handoff failure is reported as an error. A locked Mac is not a fault, nor is a tab id the session got wrong:
 *  the asking session is told why, and it is counted as an occurrence so a run of them still shows. */
export function failureIsError(why: string): boolean {
  return !why.includes(MAC_LOCKED) && !why.includes(NO_SUCH_TAB);
}

/** What `open` throws for a drive the agent failed. A refusal (inUseRefusal) is the guard working and a locked Mac is
 *  not a fault: both are a ValidationError, which the server counts as an occurrence. Anything else is an error. */
export function openFailure(why: string): Error {
  if (why.startsWith('not opened:')) return new ValidationError(why);
  const said = `the screen could not be opened: ${why}`;
  return failureIsError(why) ? new Error(said) : new ValidationError(said);
}
