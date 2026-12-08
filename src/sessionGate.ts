// Whether a SESSION may send words into another session (follow_up / resume_session called from inside a
// dispatched session, i.e. with HUB_SESSION_ID set).
//
// Waking a session re-reads its whole context on every call of the turn it starts: measured at ~250k
// tokens per call and 1-2M tokens per wake (2026-12-08 audit), against ~75k for a fresh session's first
// call. So a session reaches another only while that one is mid-turn, where the message changes work in
// flight and its context is already loaded. A session that is idle or parked is read instead
// (read_session: his words and its replies) and the work is done by the caller, or by a new session.
//
// Jared can still direct it: `jared_asked` is for when he named that session for this message himself.
// The voice orchestrator (no HUB_SESSION_ID) relays his words and is not gated here.

export interface GateRow { id: string; status: string; working?: boolean | null }

export type GateVerdict = { ok: true } | { ok: false; reason: string };

export function sessionMayMessage(target: GateRow, opts: { caller?: string | null; jaredAsked?: boolean }): GateVerdict {
  if (!opts.caller) return { ok: true };
  if (opts.jaredAsked) return { ok: true };
  if (target.id === opts.caller) return { ok: true };
  if (target.status === 'resident' && target.working === true) return { ok: true };
  const state = target.status === 'resident' ? 'idle (between turns)' : 'parked';
  return { ok: false, reason: `Not sent: that session is ${state}, and waking it re-reads its whole context. `
    + 'Read what it did with read_session (his words and its replies) and the repo docs, then do the work yourself, '
    + 'or start a new session for it, or write it into the repo docs/TODO. Pass jared_asked only when Jared named '
    + 'that session for this message himself.' };
}
