/**
 * The screen agent: answers a live screen share (status-hub docs/SCREEN.md) on the Mac.
 *
 * The phone's offer arrives as a `screen_shares` row (inserted by the hub). This claims it, starts
 * hands/bin/screenshare with the offer — ScreenCaptureKit, hardware H.264 and WebRTC, plus his taps and
 * typing posted as events — and writes back the answer, then the connection's path, and at the end why it
 * ended and the sending counters. The helper ends itself (the phone's "bye", a connection gone for 10 s,
 * none made within 30 s), so nothing here waits on it beyond reading what it prints.
 *
 * It runs inside the handoff agent's process (handoffMain.ts), under hands-launch, because the helper
 * needs the Screen Recording and Accessibility grants that launcher holds. A screen exists on one
 * machine, so there is no fallback: a share asked of a Mac that is asleep is never claimed, and the hub
 * tells the phone so when no answer comes.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { hostname } from 'node:os';
import { getClient } from './client.js';
import { onInserts } from './realtime.js';
import { shareInput } from './handoffAgent.js';
import { digest, verifyHubToken } from './hubsig.js';

const BIN = process.env.SCREENSHARE_BIN || path.join(process.cwd(), 'hands/bin/screenshare');
/** Each share is its own capture and encoder; more than this at once is a phone that lost track of one. */
const MAX_LIVE = 3;
/** Ways a share ends that are nobody's failure. */
const NORMAL = new Set(['bye', 'stopped', 'disconnected', 'closed']);

/**
 * How long a `failed` end waits for the phone's own report before it is raised. iOS can freeze the
 * phone's page while it stays visible; the frozen viewer stops answering, so the helper sees a dead peer
 * and ends the share `failed`. The page measures that freeze itself and, once it thaws, posts it in
 * `phone_stats.frozen_ms` and counts it (status-hub public/screen.js). The viewer can also leave before
 * the connection is up (closed, the app went to the background, or the app began recording, which a
 * connecting share would interrupt): its `bye` travels on the data channel, which is not open yet, so the
 * helper again sees only a dead peer, while the page's report says `why` `closed`, `hidden` or `recording`. A failure the phone has accounted for either way is counted here rather than
 * raised; one the phone has not reported by then, or reported for any other reason, is an error. The
 * report can only come once the page thaws, so the wait has to outlast the freeze itself: a 60 s freeze
 * posted its report 69 s after the Mac ended the share.
 */
export const PHONE_REPORT_WAIT_MS = 180_000;
/** Why the phone's own report accounts for a `failed` end, or '' when it does not. */
export function phoneAccounted(stats: unknown, macInputs?: unknown): string {
  const s = (stats || {}) as { frozen_ms?: unknown; why?: unknown; first_picture_ms?: unknown; inputs_sent?: unknown };
  const f = Number(s.frozen_ms);
  if (Number.isFinite(f) && f > 0) return `the phone's page was frozen ${Math.round(f / 1000)}s`;
  // It was showing and the link died (the phone changing networks): the phone saw it and opened a new share.
  if (s.why === 'disconnected') return 'the connection dropped and the phone reconnected';
  const left = s.why === 'closed' || s.why === 'hidden' || s.why === 'recording';
  // One that had shown a picture did connect, and its `bye` was lost. With every input it sent received,
  // that is all that was; otherwise the link had died without the phone seeing it, which is a fault.
  if (s.first_picture_ms != null) {
    const all = typeof s.inputs_sent === 'number' && typeof macInputs === 'number' && s.inputs_sent <= macInputs;
    return left && all ? `the phone left (${s.why}) and its bye was lost` : '';
  }
  if (left) return `the phone left before it connected (${s.why})`;
  return '';
}

/** His taps and typing that the phone sent and this Mac never received, as a sentence, or '' when none
 *  were lost. The phone counts what it sent (`inputs_sent` in its report; what it could not send at all
 *  it reports itself), the helper what arrived (`inputs` in its end stats). A report from a page too old
 *  to count is no evidence either way. */
export function inputsLost(phone: unknown, macInputs: unknown): string {
  const sent = Number((phone as { inputs_sent?: unknown } | null)?.inputs_sent);
  const got = Number(macInputs);
  if (!Number.isFinite(sent) || !Number.isFinite(got) || sent <= got) return '';
  return `${sent - got} of ${sent} inputs the phone sent never reached the Mac`;
}

/** Whether the phone saw the connection drop and replaced the share itself. Taps sent in the seconds before
 *  it could see that are lost with the connection, so they are counted rather than raised. */
export const linkDropped = (phone: unknown): boolean => (phone as { why?: unknown } | null)?.why === 'disconnected';

/** Once the phone's report has had time to come: a `failed` end it does not account for is an error, and
 *  so is input that was sent and never arrived, however the share ended. */
async function checkEnd(id: string, end: string, failed: boolean, macInputs: unknown): Promise<void> {
  const { data, error } = await getClient().from('screen_shares').select('phone_stats').eq('id', id).maybeSingle();
  if (error) console.error(`[screen] could not read the phone's report on ${id}: ${error.message}`);
  const lost = inputsLost(data?.phone_stats, macInputs);
  if (lost && linkDropped(data?.phone_stats)) console.warn(`[screen] ${id}: ${lost}: the connection dropped and the phone reconnected`);
  else if (lost) console.error(`[screen] ${id}: ${lost}`);
  if (!failed) return;
  const why = phoneAccounted(data?.phone_stats, macInputs);
  if (why) console.warn(`[screen] ${id}: share ended: ${end}: ${why}`);
  else console.error(`[screen] ${id}: share ended: ${end}`);
}

const live = new Map<string, ChildProcess>();
const liveSource = new Map<string, string>();   // share id -> the device that asked (its user agent)
const replaced = new Set<string>();            // shares ended for a newer one from the same device

async function update(id: string, fields: Record<string, unknown>): Promise<void> {
  const { error } = await getClient().from('screen_shares').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) console.error(`[screen] ${id}: could not update the row: ${error.message}`);
}

/** Why a share row must not be answered (null when the hub signed it for this id and offer). */
export const shareRefusal = (row: { id?: unknown; offer?: unknown; token?: unknown }, publicKey?: string): string | null =>
  verifyHubToken(row.token, 'screen_shares', [String(row.id), digest(String(row.offer || ''))], publicKey ? { publicKey } : {});

async function share(row: any): Promise<void> {
  const id: string = row.id;
  // Only the hub inserts shares, and a share streams this screen and takes input, so a row the hub did not
  // sign (anything else holding the service key could write one) is refused and reported (hubsig.ts). The
  // token covers the offer, so a signed row cannot be given another peer's offer.
  const why = shareRefusal(row);
  if (why) {
    console.error(`[screen] refused share ${id}: ${why}`);
    await update(id, { status: 'failed', error: `refused: ${why}` });
    return;
  }
  const t0 = Date.parse(row.created_at) || Date.now();
  // A device asking again (its page reloaded, or the app came back) has left its earlier share behind:
  // that one is ended here as `stopped` rather than left running beside the new one, where its teardown
  // would stop the new capture and its dead connection would end it as `failed`.
  for (const [old, src] of liveSource) {
    if (row.source && src === row.source) { console.log(`[screen] ${old.slice(0, 8)} replaced by ${id.slice(0, 8)} from the same device`); replaced.add(old); const c = live.get(old); c?.stdin?.write(JSON.stringify({ replaced: true }) + '\n'); c?.stdin?.end(); }
  }
  if (live.size >= MAX_LIVE) {
    console.error(`[screen] ${id}: refused, ${live.size} shares already live`);
    await update(id, { status: 'failed', error: `${live.size} shares already live` });
    return;
  }
  console.log(`[screen] ${id.slice(0, 8)} heard ${Date.now() - t0} ms after it was asked`);
  const child = spawn(BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  live.set(id, child);
  if (row.source) liveSource.set(id, row.source);
  let ended = false;
  child.on('error', (e) => console.error(`[screen] ${id}: could not start ${BIN}: ${e.message}`));
  child.stdin!.on('error', () => {});
  child.stdin!.write(JSON.stringify({ offer: row.offer, ice: row.ice || [] }) + '\n');
  createInterface({ input: child.stderr! }).on('line', (l) => console.log(`[screen] ${id.slice(0, 8)} ${l}`));
  createInterface({ input: child.stdout! }).on('line', (l) => {
    let m: any;
    try { m = JSON.parse(l); } catch { return; }
    // A replaced share's answer is not posted: the phone would connect to a helper that is already ending,
    // and see its end as a failed connection instead of as `stopped`.
    if (m.answer && replaced.has(id)) console.log(`[screen] ${id.slice(0, 8)} answer dropped: already replaced`);
    else if (m.answer) {
      console.log(`[screen] ${id.slice(0, 8)} answered ${Date.now() - t0} ms after it was asked`);
      update(id, { status: 'answered', answer: m.answer });
    }
    else if (m.connected) {
      console.log(`[screen] ${id.slice(0, 8)} connected over ${m.path} after ${Date.now() - t0} ms`);
      update(id, { status: 'live', path: m.path, connect_ms: Date.now() - t0 });
    } else if (m.first_frame_ms != null) update(id, { first_frame_ms: m.first_frame_ms });
    else if (m.input) shareInput(row.handoff || null, String(m.input));
    else if (m.end) {
      ended = true;
      const ok = NORMAL.has(m.end);
      setTimeout(() => { checkEnd(id, m.end, !ok, m.stats?.inputs).catch((e) => console.error(`[screen] ${id}: share ended: ${m.end} (${e.message || e})`)); }, PHONE_REPORT_WAIT_MS);
      update(id, { status: ok ? 'ended' : 'failed', ended_reason: m.end, ...(ok ? {} : { error: m.end }), stats: m.stats || null });
    }
  });
  child.on('exit', (code, sig) => {
    live.delete(id); liveSource.delete(id); replaced.delete(id);
    if (ended) return;
    console.error(`[screen] ${id}: screenshare exited without saying why (code ${code}, signal ${sig})`);
    update(id, { status: 'failed', error: `screenshare exited ${code ?? sig}` });
  });
}

/** Answer every screen share for this machine, for the life of the process. */
export function start(): void {
  // Shares this machine was carrying when it stopped have no helper any more (it died with the agent) and
  // no end written: they are ended here. One that was live had a viewer cut off, which is reported.
  getClient().from('screen_shares').select('id,status').eq('claimed_by', hostname()).in('status', ['new', 'answered', 'live'])
    .then(async ({ data, error }) => {
      if (error) { console.error(`[screen] could not read unfinished shares at start: ${error.message}`); return; }
      for (const r of data || []) {
        if (r.status === 'live') console.error(`[screen] share ${r.id} was live when the screen agent stopped: its viewer was cut off`);
        await update(r.id, { status: 'ended', ended_reason: 'agent restarted' });
      }
    });
  onInserts('screen_shares', share, 0, (row) => row.target === 'mac' && row.status === 'new');
  // A share asked while this agent was restarting was inserted with nobody subscribed, and nothing answers
  // it: the phone waits out its timeout and falls back to screenshots. Any still unclaimed and young enough
  // for the phone to be waiting are claimed and answered now.
  getClient().from('screen_shares').update({ claimed_by: hostname() }).eq('status', 'new').eq('target', 'mac').is('claimed_by', null)
    .gt('created_at', new Date(Date.now() - 20_000).toISOString()).select('*')
    .then(({ data, error }) => {
      if (error) { console.error(`[screen] could not claim shares asked during the restart: ${error.message}`); return; }
      for (const r of data || []) { console.log(`[screen] ${String(r.id).slice(0, 8)} was asked during the restart; answering it`); share(r); }
    });
  console.log('[screen-agent] answering screen shares');
}
