// Requests only a machine at home can answer (migration 00138): the owner's YouTube account, a
// video's details or transcript when YouTube's bot check refuses the asking machine (Fly), the Roomba, the thermostat, the HomePods and edits to their queue (musicQueueEdit.ts), and
// the image model behind the hub's /image-edit page (imageEdit.ts), and a delivered Walmart order's page (walmartOrder.ts). `ask` is the caller's side, from any
// machine; `start` is the answering side: data-http on the Pi (HOME_AGENT=1), and the Mac's home agent
// (homeAgent.ts) as the fallback, which claims only what the Pi has not. Realtime both ways, like tv_commands.
import { randomUUID } from 'crypto';
import { hostname } from 'node:os';
import { getClient } from './client.js';
import { onInserts } from './realtime.js';
import * as youtubeAccount from './youtubeAccount.js';
import * as youtube from './youtube.js';
import * as roomba from './roomba.js';
import * as homepods from './homepods.js';
import * as musicApp from './musicApp.js';
import * as musicQueueEdit from './musicQueueEdit.js';
import * as thermostat from './thermostat.js';
import * as imageEdit from './imageEdit.js';
import * as walmartOrder from './walmartOrder.js';
import { ValidationError } from './helpers.js';

// A deep history or the full subscription list is several YouTube round trips from the Pi.
const TIMEOUT_MS = 60_000;

/** Kinds with a route that does not need the home network (the thermostat through the meross cloud).
 *  When neither the Pi nor the Mac has claimed such a row by CLOUD_AFTER_MS (past the Mac's
 *  HOME_DEFER_MS, so a Mac that is up has always claimed first), the caller claims it itself, as
 *  `<host>:cloud`, and answers it that way. Winning that claim means both home machines missed it, which
 *  is reported. */
const CLOUD: Record<string, (args: Record<string, unknown>) => Promise<string>> = {
  thermostat: (a) => {
    const op = String(a.op);
    if (!thermostat.OPS.includes(op as thermostat.Op)) throw new ValidationError(`unknown op ${op}`);
    return thermostat.cloud(op as thermostat.Op, a);
  },
};
const CLOUD_AFTER_MS = 8_000;

/** A HomePods request the Pi failed because it lost the speakers goes once to the Mac, whose own link to
 *  them is separate: the Pi's Wi-Fi can lose both speakers for half a minute while the Mac stays
 *  connected (#974). Two failures say that: no speaker answered the probe, or one answered the connect
 *  and then went quiet mid-command (the TimeoutError, #976). After a timeout the command may have half
 *  run, so only ops that are safe to send twice go to the Mac then: `add`, `next` and `previous` would
 *  act twice. Asked with `on: 'mac'`, which the Pi leaves alone and the Mac claims at once. */
const UNREACHED = 'no HomePod answered on the network';
const TIMED_OUT = 'TimeoutError';
const NOT_REPEATABLE = new Set(['add', 'next', 'previous']);
export function retryOnMac(kind: string, args: Record<string, unknown>, result: Record<string, unknown>): boolean {
  // `machine: 'mac'` is the Mac's own answer (while the Pi is down the Mac answers as the fallback):
  // asking it again only repeats the failure, and a half-run play twice.
  if (kind !== 'homepods' || args.on === 'mac' || result.ok || result.machine === 'mac') return false;
  const error = String(result.error || '');
  return error.includes(UNREACHED) || (error.startsWith(TIMED_OUT) && !NOT_REPEATABLE.has(String(args.op)));
}
// How long the Mac has to claim the retry before the Pi's failure stands (it is asleep or away from home).
const MAC_CLAIM_MS = 5_000;

export async function ask(kind: string, args: Record<string, unknown>, timeoutMs = TIMEOUT_MS): Promise<string> {
  const answer = await askOnce(kind, args, timeoutMs);
  if (typeof answer === 'string') return answer;
  const { result, claimedBy } = answer;
  if (retryOnMac(kind, args, result)) {
    console.error(`[home_requests] ${kind} ${args.op ?? ''}: ${claimedBy} lost the HomePods (${result.error}); asking the Mac instead`);
    const again = await askOnce(kind, { ...args, on: 'mac' }, timeoutMs, MAC_CLAIM_MS);
    if (typeof again === 'string') return again;
    if (again.result.ok) return String(again.result.text);
    if (again.result.error !== NOT_CLAIMED) return `Failed: ${again.result.error || 'no reason given'} (on the Mac, after ${claimedBy}: ${result.error})`;
  }
  return result.ok ? String(result.text) : `Failed: ${result.error || 'no reason given'}`;
}

const NOT_CLAIMED = 'not claimed';

/** A YouTube read tried here, then asked of the home machines when YouTube's bot check refuses this
 *  machine's address (Fly's). Trying here first keeps Fly answering whatever YouTube lets through. */
async function orHome(local: () => Promise<string>, kind: string, args: Record<string, unknown>, home: typeof ask): Promise<string> {
  try { return await local(); }
  catch (e: any) {
    if (!(e instanceof youtube.BotBlocked)) throw e;
    console.log(`[youtube] ${e.message}; asking the home machines`);
    return home(kind, args);
  }
}

export const transcript = (id: string, lang?: string, query?: string, deps = { local: youtube.transcript, home: ask }): Promise<string> =>
  orHome(() => deps.local(id, lang, query), 'youtube_transcript', { id, lang, query }, deps.home);

export const video = (id: string, deps = { local: youtube.video, home: ask }): Promise<string> =>
  orHome(() => deps.local(id), 'youtube_video', { id }, deps.home);

/** One request and its answer: the stored result and who answered it, or a string for an answer that
 *  is final as it stands (nothing answered in time, the insert failed). With `claimWithinMs`, a row no
 *  machine has claimed by then is withdrawn and answered as NOT_CLAIMED. A bad argument rejects. */
async function askOnce(kind: string, args: Record<string, unknown>, timeoutMs: number, claimWithinMs = 0):
  Promise<string | { result: Record<string, unknown>; claimedBy: string }> {
  const sb = getClient();
  const id = randomUUID();
  type Answer = string | { result: Record<string, unknown>; claimedBy: string };
  return new Promise<Answer>((resolve, reject) => {
    const timers: NodeJS.Timeout[] = [];
    let settled = false, queued = false;
    const finish = (f: () => void) => { if (settled) return; settled = true; timers.forEach(clearTimeout); sb.removeChannel(ch); f(); };
    const answered = (row: any): boolean => {
      if (!row?.done_at) return false;
      const r = row.result || {};
      if (r.invalid) finish(() => reject(new ValidationError(String(r.error))));   // the caller's to correct (mcpServer reports it as one)
      else finish(() => resolve({ result: r, claimedBy: String(row.claimed_by || 'the home machine') }));
      return true;
    };
    const ch = sb.channel(`home-${id}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'home_requests', filter: `id=eq.${id}` },
        (p: any) => answered(p.new))
      // Inserted once: a channel that rejoins reports SUBSCRIBED again, and one that fails to join must
      // not hold the request back (its answer is then read at the deadline).
      .subscribe(async (status) => {
        if (queued || status === 'CLOSED') return;
        queued = true;
        if (status !== 'SUBSCRIBED') console.error(`[home_requests] ${id} (${kind}): the channel did not join (${status}); sent anyway`);
        const { error } = await sb.from('home_requests').insert({ id, kind, args });
        if (error) finish(() => resolve(`Failed: ${error.message}`));
      });
    if (claimWithinMs) timers.push(setTimeout(() => withdraw(id).then(
      (gone) => { if (gone) finish(() => resolve({ result: { ok: false, error: NOT_CLAIMED }, claimedBy: '' })); },
      (e) => console.error(`[home_requests] ${id} (${kind}) withdrawing the unclaimed row failed: ${e.message || e}`)), claimWithinMs));
    if (CLOUD[kind]) timers.push(setTimeout(() => viaCloud(id, kind, args).then(
      (r) => { if (r) finish(() => (r.invalid ? reject(new ValidationError(String(r.error))) : resolve({ result: r, claimedBy: `${hostname()}:cloud` }))); },
      (e) => console.error(`[home_requests] ${id} (${kind}) cloud fallback could not claim: ${e.message || e}`)), CLOUD_AFTER_MS));
    // The row itself is read at the deadline: a channel can stay SUBSCRIBED and deliver nothing, and
    // "nothing answered" for a request that ran makes the caller run it again.
    timers.push(setTimeout(() => sb.from('home_requests').select('claimed_by,done_at,result').eq('id', id).maybeSingle().then(
      ({ data, error }: any) => {
        if (error) return undefined;
        if (data?.done_at && !settled) {
          console.error(`[home_requests] ${id} (${kind}) was answered but its update never arrived on the channel`);
          if (answered(data)) return undefined;
        }
        return data?.claimed_by ?? null;
      }, () => undefined).then((claimedBy: any) => finish(() => {
      const text = timeoutText(kind, timeoutMs, claimedBy);
      // No answer is a failure whoever was meant to give it: reported here, the one place every ask passes.
      console.error(`[home_requests] ${id} (${kind} ${args.op ?? ''}): ${text}`);
      resolve(`Failed: ${text}`);
    })), timeoutMs));
  });
}

/** What a request with no answer by its deadline says, from who claimed it (`undefined`: the row could
 *  not be read). A claimed row with no answer means its answerer died or hung mid-request (a restart),
 *  not that no machine was there. */
export function timeoutText(kind: string, timeoutMs: number, claimedBy: string | null | undefined): string {
  const s = timeoutMs / 1000;
  if (claimedBy) return `${claimedBy} took the request but gave no answer in ${s}s (it restarted or hung mid-request).`;
  return `nothing answered in ${s}s — ${MAC_ONLY.has(kind) ? 'the Mac (home agent) is asleep, away or not running' : 'neither the Pi (data-http) nor the Mac (home agent) claimed it'}.`;
}

/** Rows this host claimed and never answered: the process answering them died mid-request (launchd or
 *  pull-repos restarting it, a crash). Checked at every start, so each claim ends in an answer or a report.
 *  The caller has given up by now; the row is closed as failed so nothing waits on it. */
export async function closeOrphans(host = hostname(), sb: any = getClient(), withinMs = 3600e3): Promise<number> {
  const { data, error } = await sb.from('home_requests').select('id, kind, args, created_at').eq('claimed_by', host)
    .is('done_at', null).gte('created_at', new Date(Date.now() - withinMs).toISOString());
  if (error) throw new Error(error.message);
  for (const row of data || []) {
    const result = { ok: false, error: 'the answering process restarted before it finished this request' };
    const { error: we } = await sb.from('home_requests').update({ done_at: new Date().toISOString(), result })
      .eq('id', row.id).is('done_at', null);
    if (we) throw new Error(we.message);
    console.error(`[home_requests] ${row.id} (${row.kind} ${row.args?.op ?? ''}) claimed at ${row.created_at} by ${host} was never answered: the process restarted mid-request`);
  }
  return (data || []).length;
}

/** Close a row no machine has claimed, so none starts on it after the caller has moved on. True when
 *  it was still unclaimed. */
async function withdraw(id: string): Promise<boolean> {
  const { data, error } = await getClient().from('home_requests')
    .update({ claimed_by: 'withdrawn', done_at: new Date().toISOString(), result: { ok: false, error: NOT_CLAIMED } })
    .eq('id', id).is('claimed_by', null).select('id');
  if (error) throw new Error(error.message);
  return !!data?.length;
}

/** The caller's own answer to a row no home machine took: claim it, run the cloud route, store the
 *  result like any answerer. Null when a home machine has it after all. */
async function viaCloud(id: string, kind: string, args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const sb = getClient();
  const { data, error } = await sb.from('home_requests').update({ claimed_by: `${hostname()}:cloud` })
    .eq('id', id).is('claimed_by', null).select('id');
  if (error) throw new Error(error.message);
  if (!data?.length) return null;
  console.error(`[home_requests] ${id} (${kind} ${args.op ?? ''}): neither the Pi nor the Mac claimed it within ${CLOUD_AFTER_MS / 1000}s; answering through the cloud`);
  let result: Record<string, unknown>;
  try { result = { ok: true, text: await CLOUD[kind](args) }; }
  catch (e: any) {
    result = { ok: false, error: String(e.message || e) };
    if (e instanceof ValidationError) result.invalid = true;
    else console.error(`[home_requests] ${id} (${kind} ${args.op ?? ''}) failed through the cloud: ${result.error}`);
  }
  const { error: we } = await sb.from('home_requests').update({ done_at: new Date().toISOString(), result }).eq('id', id);
  if (we) console.error('[home] storing the cloud answer failed', we.message);
  return result;
}

async function answer(row: any, mac = false): Promise<void> {
  if (row.done_at) return;
  let result: Record<string, unknown>;
  try {
    const op = String(row.args?.op);
    if (row.kind === 'youtube_account') {
      if (!youtubeAccount.OPS.includes(op as youtubeAccount.Op)) throw new Error(`unknown op ${op}`);
      result = { ok: true, text: await youtubeAccount.account(op as youtubeAccount.Op, row.args || {}) };
    } else if (row.kind === 'youtube_transcript') {
      const a = row.args || {};
      result = { ok: true, text: await youtube.transcript(String(a.id || ''), a.lang ? String(a.lang) : undefined, a.query ? String(a.query) : undefined) };
    } else if (row.kind === 'youtube_video') {
      result = { ok: true, text: await youtube.video(String(row.args?.id || '')) };
    } else if (row.kind === 'roomba') {
      if (!roomba.OPS.includes(op as roomba.Op)) throw new Error(`unknown op ${op}`);
      result = { ok: true, text: await roomba.roomba(op as roomba.Op, row.args || {}) };
    } else if (row.kind === 'music_app') {
      if (!musicApp.OPS.includes(op as musicApp.Op)) throw new Error(`unknown op ${op}`);
      result = { ok: true, text: await musicApp.local(op as musicApp.Op, row.args || {}) };
    } else if (row.kind === 'homepods') {
      if (!homepods.OPS.includes(op as homepods.Op)) throw new Error(`unknown op ${op}`);
      result = { ok: true, text: await homepods.local(row.args || {}) };
    } else if (row.kind === 'music_queue') {
      if (!musicQueueEdit.OPS.includes(op as musicQueueEdit.Op)) throw new Error(`unknown op ${op}`);
      result = { ok: true, text: await musicQueueEdit.local(op as musicQueueEdit.Op, row.args || {}) };
    } else if (row.kind === 'thermostat') {
      if (!thermostat.OPS.includes(op as thermostat.Op)) throw new Error(`unknown op ${op}`);
      result = { ok: true, text: await thermostat.thermostat(op as thermostat.Op, row.args || {}) };
    } else if (row.kind === 'image_edit') {
      result = { ok: true, text: await imageEdit.local(row.args || {}) };
    } else if (row.kind === 'walmart_order') {
      result = { ok: true, text: await walmartOrder.receive(String(row.args?.order_number || '')) };
      // The browser works, so any order an earlier failure left unread can be read now.
      walmartOrder.catchUp().catch((e) => console.error(`[walmart_order] looking for unread orders failed: ${e.message || e}`));
    } else throw new Error(`unknown kind ${row.kind}`);
  } catch (e: any) {
    result = { ok: false, error: String(e.message || e) };
    // The image plan's limit and the model's refusal are answers for the page to show, not this machine failing.
    if (e instanceof imageEdit.NoEdit || e instanceof imageEdit.NoPicture) Object.assign(result, e.why);
    if (e instanceof imageEdit.NoEdit) {
      result.code = e.code;
      if (e.resetsAt) result.resets_at = new Date(e.resetsAt).toISOString();
      console.log(`[home_requests] ${row.id} (image_edit) made no picture: ${e.message} ${JSON.stringify(e.why)}`);
    }
    // A bad argument goes back to the caller as one, and is reported there; it is not this machine failing.
    else if (e instanceof ValidationError) { result.invalid = true; console.log(`[home_requests] ${row.id} (${row.kind} ${row.args?.op ?? ''}) refused: ${result.error}`); }
    else console.error(`[home_requests] ${row.id} (${row.kind} ${row.args?.op ?? ''}) failed: ${result.error}`);
  }
  if (mac) result.machine = 'mac';   // so the caller does not send a HomePods failure back to the Mac (retryOnMac)
  const { error } = await getClient().from('home_requests').update({ done_at: new Date().toISOString(), result }).eq('id', row.id);
  if (error) console.error('[home] answer failed', error.message);
}

/** Kinds only the Mac can answer: the Music app (musicApp.ts), and image edits, since the ChatGPT account Codex
 *  is signed in to on the Pi is on the free plan, whose Codex has no image tool (imageEdit.ts). The Pi leaves them unclaimed and the Mac
 *  takes them at once, with no wait for a primary that will never claim them. */
const MAC_ONLY = new Set(['music_app', 'image_edit']);
/** Kinds only the Pi can answer: its automation browser is the only scripted one signed in to Walmart. With the Pi
 *  down the row is reported as never claimed, and the Pi reads the order when it is back (walmartOrder.catchUp). */
const PI_ONLY = new Set(['walmart_order']);
/** A row only the Mac answers: a Mac-only kind, or one sent to the Mac because the Pi could not do it. */
export const forMac = (row: any): boolean => MAC_ONLY.has(row.kind) || row.args?.on === 'mac';

/** The Pi (`mac` false) answers everything but the Mac-only kinds; the Mac's home agent answers those
 *  at once and the rest only after `deferMs`, as the Pi's fallback. */
export function start(deferMs = 0, mac = false) {
  closeOrphans().catch((e) => console.error(`[home_requests] checking for requests left unanswered by a restart failed: ${e.message || e}`));
  if (mac) return onInserts('home_requests', (row) => answer(row, true), (row) => (forMac(row) ? 0 : deferMs), (row) => !PI_ONLY.has(row.kind));
  // The primary connects to the thermostat now, so the first command does not wait for the Matter stack
  // to start (about 7s on the Pi). The Mac, a fallback that is often away from home, connects on demand.
  thermostat.warm();
  walmartOrder.catchUp().catch((e) => console.error(`[walmart_order] looking for unread orders failed: ${e.message || e}`));
  return onInserts('home_requests', answer, deferMs, (row) => !forMac(row));
}
