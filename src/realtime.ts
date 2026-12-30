import { hostname } from 'node:os';
import { getClient } from './client.js';

// One answerer per row, however many machines subscribe: the first to set claimed_by acts, and the rest
// see the row already taken. The table needs a nullable `claimed_by` column (00155).
export async function claim(table: string, row: any): Promise<boolean> {
  const { data, error } = await getClient().from(table).update({ claimed_by: hostname() })
    .eq('id', row.id).is('claimed_by', null).select('id');
  if (error) throw new Error(`claim failed: ${error.message}`);
  if (!data?.length) { console.log(`[${table}] ${row.id} claimed elsewhere`); return false; }
  return true;
}

/** What this machine does with one row it heard: leave it when it is not one it can answer, wait its turn when it
 *  is the fallback, claim it, and only then act. */
export function taker(table: string, handle: (row: any) => Promise<void>, deferMs: number | ((row: any) => number) = 0,
  accept: (row: any) => boolean = () => true, heard = new Map<string, number>()): (row: any) => Promise<void> {
  return async (row) => {
    heard.set(row.id, Date.now());
    if (!accept(row)) return;
    const defer = typeof deferMs === 'function' ? deferMs(row) : deferMs;
    if (defer) await new Promise((r) => setTimeout(r, defer));
    if (!(await claim(table, row))) return;
    if (defer) console.error(`[${table}] ${row.id} (${row.op || row.kind}) unclaimed after ${defer / 1000}s: answering it here, the primary is not`);
    await handle(row);
  };
}

/** Call `handle` for every INSERT on `table`, for the life of the process. A channel that errors or
 *  closes is replaced, with backoff doubling to a minute, so a Supabase outage costs one attempt a
 *  minute rather than a loop.
 *
 *  `deferMs` makes this machine the fallback: it waits that long before claiming, so a primary that is
 *  up has always claimed the row first and this one finds it taken. A row it does win is one the
 *  primary never took, which is reported as an error, since it means the primary is down. A function
 *  sets it per row, for a table where this machine is the fallback for some rows and the only answer
 *  for others.
 *
 *  Behind the subscription, a slow backstop (`sweepMissed`, every MISSED_SWEEP_MS) finds rows nobody
 *  claimed — every row is claimed by whichever machine answers it, so an unclaimed one means no machine
 *  heard it — and reports each once. It does not act on them: a TV command or a read minutes late is
 *  worse than none, and its caller has already given up.
 *
 *  `accept` leaves a row alone, unclaimed, when this machine is not the one that can answer it (a
 *  handoff for the Pi's browser, heard by the Mac). */
export function onInserts(table: string, handle: (row: any) => Promise<void>, deferMs: number | ((row: any) => number) = 0,
  accept: (row: any) => boolean = () => true, renewMs = RENEW_MS): void {
  // Ids this process received, by when, so the sweep can tell a deaf channel from a quiet table.
  const heard = new Map<string, number>();
  let subscribedAt = 0;
  let recycle: (() => void) | null = null;
  const take = taker(table, handle, deferMs, accept, heard);
  // A row inserted while no channel was subscribed (the process starting, a reconnect) is never pushed
  // to it, and the sweep below is minutes away. Each SUBSCRIBED reads what arrived in that gap and is
  // still unclaimed, so it goes through the same claim as a pushed row.
  let gapFrom = Date.now();
  const catchUp = async () => {
    const from = catchUpFrom(gapFrom, Date.now());
    const { data, error } = await getClient().from(table).select('*').is('claimed_by', null)
      .gte('created_at', new Date(from).toISOString());
    if (error) throw new Error(error.message);
    for (const row of data || []) {
      if (!heard.has(row.id)) await take(row).catch((e) => console.error(`[${table}] handler failed`, e.message));
    }
  };
  let backoff = 1000;
  let dropped = false;                 // the last channel was lost, not replaced on purpose
  const connect = () => {
    const sb = getClient();
    let replaced = false;
    let renew: ReturnType<typeof setTimeout> | undefined;
    const ch = sb.channel(`inserts-${table}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table },
        (p: any) => { take(p.new).catch((e) => console.error(`[${table}] handler failed`, e.message)); })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          backoff = 1000; subscribedAt = Date.now(); console.log(`[${table}] subscribed`);
          catchUp().catch((e) => console.error(`[${table}] catch-up after subscribing failed:`, e.message));
          clearTimeout(renew);
          if (dropped) renew = setTimeout(() => {
            console.log(`[${table}] joining again ${renewMs / 1000}s after a drop`);
            recycle?.();
          }, renewMs);
          return;
        }
        if (!replaced && (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED')) {
          replaced = true;  // removeChannel reports CLOSED too; reconnect once per channel
          dropped = true;
          clearTimeout(renew);
          if (subscribedAt) gapFrom = Date.now();
          subscribedAt = 0;
          sb.removeChannel(ch);
          setTimeout(connect, backoff);
          backoff = Math.min(backoff * 2, 60_000);
        }
      });
    recycle = () => { if (!replaced) { replaced = true; dropped = false; clearTimeout(renew); gapFrom = 0; subscribedAt = 0; sb.removeChannel(ch); setTimeout(connect, 1000); } };
  };
  connect();
  // A Mac wake fires this overdue timer before the network is back, so one failed sweep is a warning;
  // a sweep still failing SWEEP_RAISE_MS after the first failure (the next one) is the error.
  let failingSince = 0;
  let raised = false;
  setInterval(async () => {
    try {
      await sweepMissed(table);
      failingSince = 0; raised = false;
      const now = Date.now();
      for (const [id, at] of heard) if (at < now - MISSED_WINDOW_MS) heard.delete(id);
      if (!subscribedAt) return;
      const unheard = await sweepUnheard(table, heard, subscribedAt, now);
      if (!unheard.length) return;
      console.error(`[${table}] channel deaf while SUBSCRIBED: never received ${unheard.join(', ')}; resubscribing`);
      recycle?.();
    } catch (e: any) {
      const now = Date.now();
      failingSince ||= now;
      if (!raised && now - failingSince >= SWEEP_RAISE_MS) {
        raised = true;
        console.error(`[${table}] missed-row sweep failing since ${new Date(failingSince).toISOString()}:`, e.message);
      } else console.warn(`[${table}] missed-row sweep failed (will retry):`, e.message);
    }
  }, MISSED_SWEEP_MS);
}

/** Rows inserted since this channel subscribed (and old enough to have arrived) that it never received.
 *  sweepMissed only sees a row NO machine claimed, so a deaf fallback behind a healthy Pi would stay
 *  deaf unnoticed; this is each process checking its own hearing. */
export async function sweepUnheard(table: string, heard: Map<string, number>, since: number, now = Date.now()): Promise<string[]> {
  const from = Math.max(since, now - MISSED_WINDOW_MS);
  const to = now - MISSED_AFTER_MS;
  if (from >= to) return [];
  const { data, error } = await getClient().from(table).select('id')
    .gt('created_at', new Date(from).toISOString()).lt('created_at', new Date(to).toISOString());
  if (error) throw new Error(error.message);
  return (data || []).map((r: any) => r.id).filter((id: string) => !heard.has(id));
}

/** Where a catch-up read starts: a little before the gap began, but never more than CATCHUP_MAX_MS back.
 *  Older rows are the sweep's, and a request that old (a share, a TV command) is past answering. */
export function catchUpFrom(gapFrom: number, now: number): number {
  return Math.max(gapFrom - CATCHUP_MARGIN_MS, now - CATCHUP_MAX_MS);
}
// When Supabase restarts its Realtime server every socket drops at once, and a channel that rejoins while the new
// server is still starting is told SUBSCRIBED and then has its subscription deleted: nothing says so and nothing more
// arrives. So a channel that comes back after a drop is joined once more, this long after, when the server is up.
const RENEW_MS = 60_000;
const CATCHUP_MARGIN_MS = 2_000;
const CATCHUP_MAX_MS = 30_000;

// Minutes, as a backstop must be. A row is "missed" once it is older than any claim could take (the Mac
// defers 4 s), and rows older than the window were already swept or predate this process.
const MISSED_SWEEP_MS = 10 * 60_000;
const MISSED_AFTER_MS = 60_000;
const MISSED_WINDOW_MS = MISSED_SWEEP_MS + 5 * 60_000;
const SWEEP_RAISE_MS = 5 * 60_000;

export async function sweepMissed(table: string, now = Date.now()): Promise<number> {
  const sb = getClient();
  const { data, error } = await sb.from(table).select('id, created_at').is('claimed_by', null)
    .lt('created_at', new Date(now - MISSED_AFTER_MS).toISOString())
    .gt('created_at', new Date(now - MISSED_WINDOW_MS).toISOString());
  if (error) throw new Error(error.message);
  let n = 0;
  for (const row of data || []) {
    // Claimed as missed, so it is reported once whichever machines sweep, and never acted on later.
    const { data: won } = await sb.from(table).update({ claimed_by: `${hostname()}:missed` })
      .eq('id', row.id).is('claimed_by', null).select('id');
    if (!won?.length) continue;
    n++;
    console.error(`[${table}] ${row.id} from ${row.created_at} was never claimed: no machine heard it (realtime deaf or every agent down)`);
  }
  return n;
}

/**
 * Write one command row and wait for whoever acts on it to finish it. Subscribed before the insert, so an
 * answer faster than the subscription cannot be missed. The row is inserted exactly once: on the first
 * SUBSCRIBED (a channel that rejoins reports it again), or when the channel fails to join, so a deaf
 * channel does not hold the command back. At the deadline the row itself is read, because a channel can
 * stay SUBSCRIBED and deliver nothing: an answer found only there is returned, and reported, instead of
 * "nothing answered", which is what makes the caller send the command a second time. Resolves with the
 * finished row, else the last state seen (null when there is none).
 */
export function commandRow(sb: any, table: string, channel: string, id: string, row: Record<string, unknown>,
  done: (row: any) => boolean, timeoutMs: number, insertFailed: (message: string) => any): Promise<any> {
  return new Promise<any>((resolve) => {
    let last: any = null, queued = false, settled = false;
    const finish = (v: any) => { if (settled) return; settled = true; clearTimeout(timer); sb.removeChannel(ch); resolve(v); };
    const ch = sb.channel(channel)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter: `id=eq.${id}` },
        (p: any) => { last = p.new; if (done(p.new)) finish(p.new); })
      .subscribe(async (status: string) => {
        // Once given up on, never sent: the caller has been told nothing answered, and may send it again.
        if (queued || settled || status === 'CLOSED') return;
        queued = true;
        if (status !== 'SUBSCRIBED') console.error(`[realtime] ${table} ${id}: the channel did not join (${status}); the command is sent and its answer read at the deadline`);
        const { error } = await sb.from(table).insert(row);
        if (error) finish(insertFailed(error.message));
      });
    const timer = setTimeout(async () => {
      try {
        const { data, error } = await sb.from(table).select('*').eq('id', id).maybeSingle();
        if (error) throw new Error(error.message);
        if (data && done(data)) console.error(`[realtime] ${table} ${id} was finished but its update never arrived on the channel`);
        finish(data ?? last);
      } catch (e: any) {
        console.error(`[realtime] ${table} ${id}: reading it at the deadline failed: ${e.message || e}`);
        finish(last);
      }
    }, timeoutMs);
  });
}
