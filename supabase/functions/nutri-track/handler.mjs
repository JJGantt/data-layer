// The receiving end of the Nutri-Track mirror (README § The Nutri-Track mirror): checks the sender's token, hands the
// batch to nutri_track_apply() (00416), and reports what did not land. Plain JS so test/nutri-track.test.mjs runs this
// exact file; index.ts gives it the database and the ops responder.
import { deviceAuthorised } from '../workset/auth.mjs';

const MAX_CHANGES = 200, MAX_BYTES = 2_000_000;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** deps: accepted (token digests), apply(changes) -> {applied, failed}, fail(message, context) */
export async function handle(req, { accepted, apply, fail }) {
  try {
    if (!(await deviceAuthorised(req.headers.get('x-mirror-token') || '', accepted || ''))) return json({ error: 'unauthorized' }, 401);
    if (req.method !== 'POST') return json({ error: 'not found' }, 404);
    const text = await req.text();
    let changes = null;
    if (text.length <= MAX_BYTES) { try { changes = JSON.parse(text)?.changes; } catch { /* answered below */ } }
    if (!Array.isArray(changes) || changes.length > MAX_CHANGES) return json({ error: 'bad batch' }, 400);
    const { applied, failed } = await apply(changes);
    if (failed.length) await fail(`${failed.length} change(s) not applied: ${failed[0].error}`, { failed: failed.slice(0, 10) });
    return json({ applied });
  } catch (e) {
    await fail(`failed: ${e instanceof Error ? e.message : e}`);
    return json({ error: 'server error' }, 500);
  }
}
