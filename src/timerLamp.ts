/**
 * A running timer, on the floor lamp (README § Timers on the floor lamp): the lit part drains as the time passes, green
 * through yellow to red, flashes red when the timer goes off, and the lamp goes back to how it was.
 *
 * Runs in data-http on the Pi, and as the fallback in the home agent on the Mac and then on Fly (timerLampMain.ts). One machine
 * drives the lamp at a time, by the `timer_lamp` row: it takes the row, beats on it, and keeps the lamp's earlier state
 * in it, so a machine that takes over can still put the lamp back.
 */
import { getClient } from './client.js';
import { GoveeLamp, SECTIONS, showsTimer, type Before, type Rgb } from './goveeLamp.js';

export const LIGHT = 'floor_lamp';
/** How long it flashes: the hub ends a timer about ten seconds after its moment, which ends the flash sooner. */
export const RING_MS = 12_000;
const BEAT_MS = 10_000;
export const STALE_MS = 25_000;
const BACKSTOP_MS = 10 * 60_000;
const RENEW_MS = 60_000;
const SLOW_MS = 10_000;
/** The lamp stopped answering on every route while being sent one change a second with resends on top (#3089), so a
 *  countdown changes it at most this often and never with more than MAX_WAITING changes unanswered. */
const PAINT_MS = 2_000;
const MAX_WAITING = 3;   // a flash a second, answered two seconds later
/** Between tries to put back a lamp that did not answer, doubling up to the last. */
const RETRY_MS = [30_000, 10 * 60_000];

export type Timer = { id: string; key: string; when: number; total: number };
export type State = { holder: string | null; before: Before | null; yielded: string | null; ageMs: number };
export type Store = {
  timers(): Promise<Timer[]>;
  state(): Promise<State>;
  take(): Promise<boolean>;
  save(fields: { before?: Before | null; holder?: null; yielded?: string }): Promise<void>;
};
export type Lamp = Pick<GoveeLamp, 'taken' | 'open' | 'close' | 'status' | 'start' | 'paint' | 'restore'>;

/** Green with all of it left, yellow at half, red at the end. */
export function colorAt(left: number): Rgb {
  if (left >= 0.5) { const t = (1 - left) * 2; return [Math.round(255 * t), Math.round(255 - 75 * t), 0]; }
  return [255, Math.round(360 * left), 0];
}
/** Each section is an eighth of the time; the one running out dims. */
export function frameAt(left: number): Rgb[] {
  const f = Math.min(1, Math.max(0, left)), c = colorAt(f);
  return Array.from({ length: SECTIONS }, (_, i) => {
    const lit = Math.min(1, Math.max(0, f * SECTIONS - i));
    return c.map((v) => Math.round(v * lit)) as Rgb;
  });
}
export const flashAt = (sinceMs: number): Rgb[] =>
  Array.from({ length: SECTIONS }, () => (Math.floor(sinceMs / 1000) % 2 ? [0, 0, 0] : [255, 0, 0]) as Rgb);

/** The timer to show: the one that goes off first, a ringing one included. */
export const pick = (timers: Timer[], now: number): Timer | null =>
  timers.filter((t) => now < t.when + RING_MS).sort((a, b) => a.when - b.when)[0] ?? null;

/** Times in list_items are his wall clock with no zone, which every machine here runs on. */
export function toTimer(r: { id: string; due: string | null; scheduled_at: string | null; created: string | null }): Timer | null {
  const moment = r.scheduled_at || r.due;
  const when = moment ? new Date(moment).getTime() : NaN;
  if (isNaN(when)) return null;
  const from = r.created ? new Date(r.created).getTime() : NaN;
  return { id: r.id, key: `${r.id}@${moment}`, when, total: Math.max(1000, isNaN(from) ? 0 : when - from) };
}

export class TimerLamp {
  private timers: Timer[] = [];
  private wake: (() => void) | null = null;
  private stirred = false;                     // the timers changed while nothing was idling
  private heard = new Map<string, number>();   // when this machine first saw each timer
  private gaveUp = new Set<string>();
  private retryAt = 0;                         // when to try again to put back a lamp that did not answer
  private retryMs = RETRY_MS[0];
  constructor(private store: Store, private lamp: Lamp, private holder: string, private deferMs = 0) {}

  known(id: string): boolean { return this.timers.some((t) => t.id === id); }

  /** Read the running timers again. Answers the ones not known before. */
  async reload(): Promise<Timer[]> {
    const next = await this.store.timers(), old = new Set(this.timers.map((t) => t.key));
    const fresh = next.filter((t) => !old.has(t.key));
    const changed = fresh.length > 0 || next.length !== this.timers.length;
    this.timers = next;
    for (const t of fresh) this.heard.set(t.key, Date.now());
    for (const k of this.heard.keys()) if (!next.some((t) => t.key === k)) { this.heard.delete(k); this.gaveUp.delete(k); }
    if (changed) { this.stirred = true; this.wake?.(); }
    return fresh;
  }

  /** Until `ms` from now, or the timers change. */
  private idle(ms = Infinity): Promise<void> {
    if (this.stirred) { this.stirred = false; return Promise.resolve(); }
    return new Promise((resolve) => {
      const t = ms === Infinity ? undefined : setTimeout(() => this.wake?.(), Math.min(Math.max(0, ms), 2 ** 31 - 1));
      this.wake = () => { clearTimeout(t); this.wake = null; this.stirred = false; resolve(); };
    });
  }

  async run(): Promise<never> {
    let wait = 1000;
    for (;;) {
      try { await this.idle(await this.step()); wait = 1000; }
      catch (e: any) {
        console.error(`[timer-lamp] ${e.message}`);
        await this.idle(wait);
        wait = Math.min(wait * 2, 60_000);
      }
    }
  }

  /** One decision; answers how long until the next, unless the timers change first. */
  async step(): Promise<number> {
    const now = Date.now(), t = pick(this.timers, now);
    const s = await this.store.state();
    if (!t && !s.before) return Infinity;
    if (!t && now < this.retryAt) return this.retryAt - now;
    if (s.holder && s.holder !== this.holder && s.ageMs < STALE_MS) return STALE_MS - s.ageMs + this.deferMs;
    if (t && (s.yielded === t.key || this.gaveUp.has(t.key))) return t.when + RING_MS - now;
    const waited = t ? now - (this.heard.get(t.key) ?? now) : this.deferMs;
    if (waited < this.deferMs) return this.deferMs - waited;
    if (!(await this.store.take())) return 1000;
    if (this.deferMs && !this.retryAt) console.error(`[timer-lamp] ${t ? `timer ${t.id}` : 'putting the lamp back'}: nobody ahead of ${this.holder} is doing it, doing it here`);
    await this.show(s.before, t);
    return 0;
  }

  private async show(before: Before | null, first: Timer | null): Promise<void> {
    const { lamp, store } = this;
    // Painted without waiting for the answer, which can take longer than a flash; one that never comes ends the show.
    const painting = new Set<Promise<void>>();
    let failed: Error | null = null;
    let current = first, beat = Date.now(), lit = false, checked = '', last = '';
    try {
      await lamp.open();
      if (!first && before && !showsTimer(await lamp.status())) {
        console.log('[timer-lamp] the lamp is no longer as the timer left it: leaving it');
        this.retryAt = 0;
        return await store.save({ holder: null, before: null });
      }
      if (!before) { before = await lamp.status(); await store.save({ before }); }
      for (;;) {
        const now = Date.now(), t = pick(this.timers, now);
        if (!t) break;
        current = t;
        if (failed) throw failed;
        if (lamp.taken) {
          console.log(`[timer-lamp] he changed the lamp during timer ${t.id}: leaving it to him`);
          return await store.save({ holder: null, before: null, yielded: t.key });
        }
        if (now - beat >= BEAT_MS) {
          beat = now;
          // A beat that fails is not a lease lost: another machine painting the same timer shows the same thing.
          const mine = await store.take().catch((e) => { console.warn(`[timer-lamp] beat failed: ${e.message}`); return true; });
          if (!mine) { console.error(`[timer-lamp] another machine took the lamp from ${this.holder} during timer ${t.id}`); return; }
        }
        const left = t.when - now;
        // Before it flashes, be sure it is still set: a cancel this machine never heard must not go off.
        if (left <= 0 && checked !== t.key) { checked = t.key; await this.reload().catch((e) => console.warn(`[timer-lamp] re-read failed: ${e.message}`)); continue; }
        const frame = left > 0 ? frameAt(left / t.total) : flashAt(-left);
        if (!lit) {
          await lamp.start(frame);
          lit = true;
          last = JSON.stringify(frame);
          const took = Date.now() - (this.heard.get(t.key) ?? now) - this.deferMs;
          console.log(`[timer-lamp] showing timer ${t.id}, ${Math.round(left / 1000)}s left, lit ${took}ms after it was heard`);
          if (took > SLOW_MS) console.warn(`[timer-lamp] the lamp took ${took}ms to show timer ${t.id}`);
        } else if (JSON.stringify(frame) !== last && painting.size < MAX_WAITING) {
          const p: Promise<void> = lamp.paint(frame).catch((e) => { failed = e; }).finally(() => painting.delete(p));
          painting.add(p);
          last = JSON.stringify(frame);
        }
        // 256 steps over the whole timer is finer than the eye sees, and a long one then sends little.
        const next = left > 0 ? Math.min(left, Math.max(PAINT_MS, t.total / 256), BEAT_MS) : 1000 - (-left % 1000);
        await this.idle(next - (Date.now() - now));
      }
      await Promise.all(painting);          // a resend must not land on the lamp after it is put back
      await lamp.restore(before);
      await store.save({ holder: null, before: null });
      this.retryAt = 0; this.retryMs = RETRY_MS[0];
      console.log('[timer-lamp] the lamp is back as it was');
    } catch (e: any) {
      const again = !current && this.retryAt > 0, what = `[timer-lamp] ${current ? `timer ${current.id}` : 'putting the lamp back'} on ${this.holder}: ${e.message}`;
      if (again) console.log(what); else console.error(what);      // the first failure is the report; the tries after it are the handling
      const running = pick(this.timers, Date.now());
      if (running) this.gaveUp.add(running.key);
      else { this.retryAt = Date.now() + this.retryMs; this.retryMs = Math.min(this.retryMs * 2, RETRY_MS[1]); }
      // `before` stays until the lamp is really back: another machine, or a later try, needs it.
      await store.save({ holder: null });
    } finally { lamp.close(); }
  }
}

function supabaseStore(holder: string): Store {
  const sb = getClient();
  const must = ({ data, error }: { data: any; error: any }, what: string) => { if (error) throw new Error(`${what}: ${error.message}`); return data; };
  return {
    async timers() {
      // Only unfinished ones, and an unfinished timer is ended by the hub seconds after its moment, so this stays short.
      const rows = must(await sb.from('list_items').select('id, due, scheduled_at, created').eq('timer', true).eq('deleted', false).is('completed_at', null), 'reading the timers');
      return rows.map(toTimer).filter((t: Timer | null) => t && Date.now() < t.when + RING_MS);
    },
    async state() {
      const [r] = must(await sb.rpc('timer_lamp_state', { p_light: LIGHT }), 'reading timer_lamp');
      return { holder: r.holder, before: r.before, yielded: r.yielded, ageMs: r.age_s == null ? Infinity : r.age_s * 1000 };
    },
    async take() {
      return must(await sb.rpc('timer_lamp_take', { p_light: LIGHT, p_holder: holder, p_stale_s: STALE_MS / 1000 }), 'taking the lamp').length > 0;
    },
    async save(fields) {
      must(await sb.from('timer_lamp').update(fields).eq('light', LIGHT).eq('holder', holder), 'writing timer_lamp');
    },
  };
}

/** Follow the timers for the life of the process. `deferMs` is how long a fallback leaves a new timer to the machines
 *  ahead of it; `atHome`, that the lamp can be reached straight over the home network. */
export function start(holder: string, deferMs = 0, atHome = false): void {
  const engine = new TimerLamp(supabaseStore(holder), new GoveeLamp(LIGHT, atHome), holder, deferMs);
  const reload = () => engine.reload().catch((e) => { console.error(`[timer-lamp] ${e.message}`); return [] as Timer[]; });
  const sb = getClient();
  let backoff = 1000, recycle = () => {};
  const connect = (renew: boolean) => {
    let over = false, renewing: NodeJS.Timeout | undefined;
    const again = (dropped: boolean) => {
      if (over) return;
      over = true; clearTimeout(renewing); sb.removeChannel(ch);
      setTimeout(() => connect(dropped), backoff);
      backoff = Math.min(backoff * 2, 60_000);
    };
    recycle = () => again(false);
    const ch = sb.channel('timer-lamp')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'list_items' },
        (p: any) => { if (p.new?.timer || engine.known(p.new?.id ?? p.old?.id)) reload(); })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          backoff = 1000; reload();
          // Joined again once after a drop, for the reason onInserts does (realtime.ts RENEW_MS).
          if (renew) renewing = setTimeout(() => again(false), RENEW_MS);
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') again(true);
      });
  };
  connect(false);
  setInterval(async () => {
    // A timer set this minute may simply have beaten its own event here.
    const missed = (await reload()).filter((t) => Date.now() - (t.when - t.total) > 60_000);
    if (!missed.length) return;
    console.error(`[timer-lamp] channel deaf: the backstop found timer ${missed.map((t) => t.id).join(', ')}; resubscribing`);
    recycle();
  }, BACKSTOP_MS);
  engine.run();
}
