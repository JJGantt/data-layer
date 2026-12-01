// Requests only a machine at home can answer (migration 00138): the owner's YouTube account, the Roomba, the thermostat, the HomePods and edits to their queue (musicQueueEdit.ts). `ask` is the caller's side, from any
// machine; `start` is the answering side: data-http on the Pi (HOME_AGENT=1), and the Mac's home agent
// (homeAgent.ts) as the fallback, which claims only what the Pi has not. Realtime both ways, like tv_commands.
import { randomUUID } from 'crypto';
import { getClient } from './client.js';
import { onInserts } from './realtime.js';
import * as youtubeAccount from './youtubeAccount.js';
import * as roomba from './roomba.js';
import * as homepods from './homepods.js';
import * as musicApp from './musicApp.js';
import * as musicQueueEdit from './musicQueueEdit.js';
import * as thermostat from './thermostat.js';
import { ValidationError } from './helpers.js';

// A deep history or the full subscription list is several YouTube round trips from the Pi.
const TIMEOUT_MS = 60_000;

export async function ask(kind: string, args: Record<string, unknown>, timeoutMs = TIMEOUT_MS): Promise<string> {
  const sb = getClient();
  const id = randomUUID();
  return new Promise<string>((resolve, reject) => {
    const ch = sb.channel(`home-${id}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'home_requests', filter: `id=eq.${id}` },
        (p: any) => {
          if (!p.new?.done_at) return;
          sb.removeChannel(ch);
          const r = p.new.result || {};
          if (r.invalid) reject(new ValidationError(String(r.error)));   // the caller's to correct (mcpServer reports it as one)
          else resolve(r.ok ? String(r.text) : `Failed: ${r.error || 'no reason given'}`);
        })
      .subscribe(async (status) => {
        if (status !== 'SUBSCRIBED') return;
        const { error } = await sb.from('home_requests').insert({ id, kind, args });
        if (error) { sb.removeChannel(ch); resolve(`Failed: ${error.message}`); }
      });
    setTimeout(() => { sb.removeChannel(ch); resolve(`Failed: nothing answered in ${timeoutMs / 1000}s — ${MAC_ONLY.has(kind) ? 'the Mac (home agent) is asleep, away or not running' : 'neither the Pi (data-http) nor the Mac (home agent), or their browser hung'}.`); }, timeoutMs);
  });
}

async function answer(row: any): Promise<void> {
  if (row.done_at) return;
  let result: Record<string, unknown>;
  try {
    const op = String(row.args?.op);
    if (row.kind === 'youtube_account') {
      if (!youtubeAccount.OPS.includes(op as youtubeAccount.Op)) throw new Error(`unknown op ${op}`);
      result = { ok: true, text: await youtubeAccount.account(op as youtubeAccount.Op, row.args || {}) };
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
    } else throw new Error(`unknown kind ${row.kind}`);
  } catch (e: any) {
    result = { ok: false, error: String(e.message || e) };
    // A bad argument goes back to the caller as one, and is reported there; it is not this machine failing.
    if (e instanceof ValidationError) { result.invalid = true; console.log(`[home_requests] ${row.id} (${row.kind} ${row.args?.op ?? ''}) refused: ${result.error}`); }
    else console.error(`[home_requests] ${row.id} (${row.kind} ${row.args?.op ?? ''}) failed: ${result.error}`);
  }
  const { error } = await getClient().from('home_requests').update({ done_at: new Date().toISOString(), result }).eq('id', row.id);
  if (error) console.error('[home] answer failed', error.message);
}

/** Kinds only the Mac can answer: the Music app (musicApp.ts). The Pi leaves them unclaimed and the Mac
 *  takes them at once, with no wait for a primary that will never claim them. */
const MAC_ONLY = new Set(['music_app']);

/** The Pi (`mac` false) answers everything but the Mac-only kinds; the Mac's home agent answers those
 *  at once and the rest only after `deferMs`, as the Pi's fallback. */
export function start(deferMs = 0, mac = false) {
  if (mac) return onInserts('home_requests', answer, (row) => (MAC_ONLY.has(row.kind) ? 0 : deferMs));
  // The primary connects to the thermostat now, so the first command does not wait for the Matter stack
  // to start (about 7s on the Pi). The Mac, a fallback that is often away from home, connects on demand.
  thermostat.warm();
  return onInserts('home_requests', answer, deferMs, (row) => !MAC_ONLY.has(row.kind));
}
