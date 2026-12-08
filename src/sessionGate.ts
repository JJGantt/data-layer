// When a SESSION (HUB_SESSION_ID set) sends words into another session with follow_up or resume_session.
//
// Waking a session re-reads its whole context on every call of the turn it starts: measured at ~250k
// tokens per call and 1-2M tokens per wake (2026-12-08 audit), against ~75k for a fresh session's first
// call. So a session messages another freely only while that one is mid-turn. Waking one that is idle or
// parked stays possible, but only deliberately: the caller states why in `wake_reason`, which is logged.
// Without it the call is answered with how to proceed instead (read the session, do the work fresh).
// The voice orchestrator and Jared's own sends (no HUB_SESSION_ID) are not affected.

export interface GateRow { id: string; status: string; working?: boolean | null }

export type GateVerdict = { ok: true; woke?: string } | { ok: false; reason: string };

export function sessionMayMessage(target: GateRow, opts: { caller?: string | null; wakeReason?: string | null }): GateVerdict {
  if (!opts.caller) return { ok: true };
  if (target.id === opts.caller) return { ok: true };
  if (target.status === 'resident' && target.working === true) return { ok: true };
  const why = String(opts.wakeReason || '').trim();
  if (why) return { ok: true, woke: why };
  const state = target.status === 'resident' ? 'idle (between turns)' : 'parked';
  return { ok: false, reason: `Not sent: that session is ${state}, and waking it re-reads its whole context. `
    + 'Usually the right move is to read it with read_session (his words and its replies) and the repo docs, then do the '
    + 'work yourself, start a new session for it, or write it into the repo docs/TODO. If waking it really is necessary '
    + '(Jared named it, or it is waiting on exactly this), call again with `wake_reason` saying why.' };
}
