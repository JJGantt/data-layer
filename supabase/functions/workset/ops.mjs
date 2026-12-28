// The Watchset app's failures, and this function's own, sent to the ops responder
// (health/responder/README.md). The app has no reporter or hub credential of its own: it posts its
// failure lines to `POST /log` with the device token it already holds, and this forwards them with the
// responder's OPS_TOKEN (a function secret), the way the hub forwards the watch's lines from
// /api/clientlog (status-hub server/lib/clientfail.js). Plain JS rather than TS so the node test suite
// (test/workset-ops.test.mjs) runs this exact file.
//
// A line is a failure when the app marks it `level: 'error'` or its name ends `-failed` / `-broken`,
// so a new failure path in the app is reported without anything here naming it. `level: 'warn'` is a
// failure the app outlasted by itself (a set report that went through only on a later attempt): it is
// sent as an occurrence, counted at the responder rather than raised. One kind is dropped because it is
// already reported: an `HTTP 500` from this function, which reported its own failure when it answered.

const FAILURE_NAME = /-(failed|broken)$/;
const OWN_500 = /^HTTP 500\b/;
export const SERVICE = 'workset';
export const MAX_LINES = 50;

// The largest `diagnostic` passed on: the app's CrashReport (errors, steps, a crash's stack), about 20 KB at most.
const MAX_DIAGNOSTIC = 200e3;

const clip = (v, n = 160) => String(v == null ? '' : v).slice(0, n);

/** One of the app's log lines → `{ kind: 'error' | 'occurrence', item }` for the responder, or null. */
export function lineFailure(l, now = new Date()) {
  if (!l || typeof l !== 'object' || typeof l.ev !== 'string') return null;
  const occurrence = l.level === 'warn';
  if (!(occurrence || l.level === 'error' || FAILURE_NAME.test(l.ev))) return null;
  const why = l.error ?? l.why ?? '';
  if (OWN_500.test(String(why))) return null;
  // Every other field the line carried goes with it: it is what the watch knew at that moment.
  const { ev, t, build, level: _l, error: _e, why: _w, diagnostic, ...fields } = l;
  const context = { at: t, build, look: 'Workset README § Failure reporting' };
  if (Object.keys(fields).length) context.fields = fields;
  // Passed on unmarked as trusted: the token is in every copy of the app, so the responder rebuilds it by shape.
  const knew = !occurrence && diagnostic && typeof diagnostic === 'object' && JSON.stringify(diagnostic).length <= MAX_DIAGNOSTIC;
  return {
    kind: occurrence ? 'occurrence' : 'error',
    item: { machine: 'client', service: SERVICE, message: `${SERVICE} ${clip(ev, 60)}${why ? `: ${clip(why)}` : ''}`,
      at: now.toISOString(), context, ...(knew ? { diagnostic } : {}) },
  };
}

/** POST each kind to the first responder URL that takes it. True only when every item was accepted. */
export async function forward(items, { urls, token, fetchImpl = fetch, timeoutMs = 5000 }) {
  if (!items.length) return true;
  if (!token || !urls.length) return false;
  const byKind = { error: [], occurrence: [] };
  for (const { kind, item } of items) byKind[kind].push(item);
  for (const [kind, list] of Object.entries(byKind)) {
    if (!list.length) continue;
    let sent = false;
    for (const u of urls) {
      try {
        const r = await fetchImpl(`${u}/${kind}`, {
          method: 'POST', signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(list),
        });
        if (r.ok) { sent = true; break; }
      } catch { /* the next one */ }
    }
    if (!sent) return false;
  }
  return true;
}

/** `POST /log` body `{lines}` → the failures among them, or null when the body is not a batch. */
export function batchFailures(body, now = new Date()) {
  if (!body || !Array.isArray(body.lines) || body.lines.length > MAX_LINES) return null;
  return body.lines.map((l) => lineFailure(l, now)).filter(Boolean);
}

/** This function's own failure, as the responder item. */
export function ownFailure(message, context, now = new Date()) {
  return { kind: 'error', item: { machine: 'supabase', service: 'workset-function', message: clip(message, 300),
    at: now.toISOString(), context } };
}

/** OPS_URLS (comma list) with the Fly responder as the default. */
export function responderUrls(env) {
  return (env || 'https://ops-responder.fly.dev').split(',').map((s) => s.trim()).filter(Boolean);
}
