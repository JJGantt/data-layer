// Whose turn it is to make the day's dump: one app_settings row (`supabase_backup`), changed only by a write that names
// the exact value it replaces, so of two machines writing at once one wins. The row holds
//   { day, state: running | done | failed, by, token, beat, dump?, error?, last? }
// `beat` is when its holder last showed life; a running claim quiet for LEASE_MS is anyone's. `last` is the latest finished
// dump, kept while the next is being made. Times are the database's, so a machine with a wrong clock cannot steal one.
// The table is broadcast to the hub and the voice server, so the holder beats every few minutes, not every page.
import { randomUUID } from 'node:crypto';

export const LEASE_MS = Number(process.env.BACKUP_LEASE_MS) || 15 * 60_000;
export const BEAT_MS = LEASE_MS / 4;
export class Lost extends Error {}

export function ledger(request, name = process.env.BACKUP_LEDGER || 'supabase_backup') {
  const row = `/rest/v1/app_settings?key=eq.${name}`;
  async function read() {
    const res = await request(`${row}&select=value`);
    if (!res.ok || !Array.isArray(res.body)) throw new Error(`reading the backup claim: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    const raw = res.body[0]?.value ?? null;
    return { raw, state: raw === null ? null : JSON.parse(raw), now: res.date };
  }
  async function swap(raw, next) {
    const value = JSON.stringify(next);
    const res = raw === null
      ? await request('/rest/v1/app_settings', { method: 'POST', body: { key: name, value }, prefer: 'return=representation' })
      : await request(`${row}&value=eq.${encodeURIComponent(raw)}`, { method: 'PATCH', body: { value }, prefer: 'return=representation' });
    if (!res.ok && res.status !== 409) throw new Error(`writing the backup claim: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    if (res.ok && res.body?.length === 1) return value;
    // Refused, or a retry of a write whose answer was lost: the row says which.
    return (await read()).raw === value ? value : null;
  }
  return {
    read,
    /** Take the day from `seen` (a read()). Null when another machine got there first. */
    async take(seen, { day, by }) {
      const s = seen.state, last = s?.state === 'done' ? { day: s.day, by: s.by, ...s.dump } : s?.last;
      const mine = { day, state: 'running', by, token: randomUUID(), beat: new Date(seen.now).toISOString(), ...(last ? { last } : {}) };
      let raw = await swap(seen.raw, mine), beaten = Date.now();
      if (!raw) return null;
      const write = async (next) => {
        const got = await swap(raw, next);
        if (!got) throw new Lost('another machine took over this dump');
        raw = got; beaten = Date.now();
      };
      return {
        last,
        beat: async () => { if (Date.now() - beaten >= BEAT_MS) await write({ ...mine, beat: new Date((await read()).now).toISOString() }); },
        done: (dump) => write({ ...mine, state: 'done', dump, last: undefined }),
        failed: (error) => write({ ...mine, state: 'failed', error: String(error).slice(0, 300) }),
      };
    },
  };
}
