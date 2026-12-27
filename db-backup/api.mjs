// Supabase over HTTP for the backup: one patient request at a time.
const waits = () => (process.env.BACKUP_WAITS_MS || '2000,5000,15000,30000,60000,60000,60000').split(',').map(Number);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function api({ url, key }) {
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  /** One request, read to the end of its answer: { status, body, bytes, date }. The Mac's run often starts at a wake, before
   *  DNS answers, so a dropped connection, a 5xx or a 429 is tried again for about four minutes; `path` may be a function
   *  of the attempt. */
  return async function request(path, { method = 'GET', body, prefer } = {}) {
    const ws = waits();
    for (let i = 0; ; i++) {
      const p = typeof path === 'function' ? path(i) : path;
      let why;
      try {
        const res = await fetch(url + p, { method, signal: AbortSignal.timeout(120_000), body: body === undefined ? undefined : JSON.stringify(body),
          headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(prefer ? { Prefer: prefer } : {}) } });
        const text = await res.text();
        if (res.status < 500 && res.status !== 429 || i >= ws.length) {
          let json; try { json = text ? JSON.parse(text) : null; } catch { json = undefined; }
          return { status: res.status, ok: res.ok && json !== undefined, body: json, text, bytes: text.length, date: Date.parse(res.headers.get('date')) || Date.now() };
        }
        why = `HTTP ${res.status}`;
      } catch (e) {
        if (i >= ws.length) throw e;
        why = `${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`;
      }
      console.warn(`  ${p.split('?')[0]}: ${why} (will retry)`);
      await sleep(ws[i]);
    }
  };
}
