/** What the handoff agent (handoffAgent.ts) keeps so an action lands only on a screen its sender had seen: the
 *  recent screenshots of each handoff by their number, and a line per handoff its actions wait in. */

/** Each handoff's last `keep` screenshots by `seq`. More than one, because several actions can be made on one
 *  screenshot (quick taps), and each acted on makes a new one. */
export class Shots<S> {
  private held = new Map<string, Map<number, S>>();
  constructor(private keep = 8) {}
  put(handoff: string, seq: number, shot: S): void {
    const mine = this.held.get(handoff) || new Map<number, S>();
    mine.delete(seq);
    mine.set(seq, shot);
    while (mine.size > this.keep) mine.delete(mine.keys().next().value!);
    this.held.set(handoff, mine);
  }
  /** The screenshot `seq`, or undefined when it is not held (never the newest in its place). A sender that gave no
   *  `seq` gets the newest. */
  at(handoff: string, seq?: number | null): S | undefined {
    const mine = this.held.get(handoff);
    return seq == null ? [...(mine?.values() || [])].pop() : mine?.get(seq);
  }
  drop(handoff: string): void { this.held.delete(handoff); }
}

/** Runs the work given for one key one at a time, in the order it was given; different keys do not wait for each
 *  other. One that throws does not stop the next. */
export function inOrder(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const last = new Map<string, Promise<unknown>>();
  return (key, work) => {
    const p = (last.get(key) || Promise.resolve()).then(work, work);
    const settled = p.then(() => {}, () => {});
    last.set(key, settled);
    void settled.then(() => { if (last.get(key) === settled) last.delete(key); });
    return p;
  };
}
