import { ValidationError } from './helpers.js';

/** A failure desk.ts answered rather than threw. `input`: the caller named something wrong (no such session, already
 *  there) and can correct it. `saved` present: it was reported and kept as a dead letter where it happened. */
export type Refused = { ok: false; error: string; input?: true; saved?: string | null };

/** Already reported where it happened, so the tool answers with it and does not report it a second time. */
export class ReportedError extends Error {
  constructor(message: string) { super(message); this.name = 'ReportedError'; }
}

/** What a session tool throws for a failed answer, so none reaches the caller looking like a result. */
export function toolFailure(r: Refused): Error {
  if (r.input) return new ValidationError(r.error);
  return 'saved' in r ? new ReportedError(r.error) : new Error(r.error);
}
