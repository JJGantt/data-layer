// A small in-memory stand-in for Supabase's REST API, so a test can run the real modules through the real
// client: what was written, in what order, and what is left when one write is refused. It knows only what
// the modules under test send: filters, order, range, insert, upsert, update, delete, single.
//
// Call `await fakeRest()` BEFORE importing anything from dist: the client reads SUPABASE_URL once.
import { createServer } from 'node:http';

const NOT_FILTERS = new Set(['select', 'order', 'limit', 'offset', 'columns', 'on_conflict']);
const cell = (v) => (v === null || v === undefined ? null : typeof v === 'boolean' ? String(v) : v);
function matches(row, key, expr) {
  let [, not, op, val] = /^(not\.)?(\w+)\.(.*)$/s.exec(expr);
  const v = cell(row[key]);
  const like = (flags) => new RegExp(`^${val.replace(/\\(.)|[%*]|[.+?^${}()|[\]]/g, (m, e) => (e ? `\\${e}` : m === '%' || m === '*' ? '.*' : `\\${m}`))}$`, flags).test(String(v));
  const hit = op === 'eq' ? String(v) === val : op === 'neq' ? String(v) !== val : op === 'is' ? String(v) === val
    : op === 'in' ? val.slice(1, -1).split(',').map((s) => s.replace(/^"|"$/g, '')).includes(String(v))
    : op === 'gt' ? v > val : op === 'gte' ? v >= val : op === 'lt' ? v < val : op === 'lte' ? v <= val
    : op === 'like' ? like('') : op === 'ilike' ? like('i') : (() => { throw new Error(`fakeRest: operator ${op}`); })();
  return not ? !hit : hit;
}

/** { tables, log, refuse, close }: `tables` is the data (name -> rows), `log` every write as 'METHOD table',
 *  `columns` the columns a table really has (name -> array; reading any other is refused, as Postgres does),
 *  `refuse` a function (method, table, body) that returns a message (or a { message, code }) to fail that request with. */
export async function fakeRest(keys = {}) {
  const db = { tables: {}, log: [], columns: {}, refuse: null, nextId: 1 };
  const server = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const url = new URL(req.url, 'http://x'), table = url.pathname.split('/').pop();
    const answer = (status, v) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(v === undefined ? '' : JSON.stringify(v)); };
    if (req.url.length > 12_000) { res.writeHead(400); return res.end('Bad Request'); }   // the gateway refuses a long URL
    if (url.pathname.startsWith('/storage/')) return answer(200, { Key: url.pathname, Id: 'x' });   // an upload: accepted, not kept
    try {
      const sent = body ? JSON.parse(body) : null;
      if (req.method !== 'GET') db.log.push(`${req.method} ${table}`);
      const no = db.refuse?.(req.method, table, sent);
      if (no) return answer(400, no.message ? no : { message: no, code: 'TEST' });
      const unknown = db.columns[table] && (url.searchParams.get('select') || '*').split(',').find((c) => c !== '*' && !db.columns[table].includes(c));
      if (unknown) return answer(400, { message: `column ${table}.${unknown} does not exist`, code: '42703' });
      const rows = (db.tables[table] ??= []);
      const hit = (r) => [...url.searchParams].every(([k, v]) => NOT_FILTERS.has(k) || matches(r, k, v));
      let out;
      if (req.method === 'GET') {
        out = rows.filter(hit);
        for (const o of (url.searchParams.get('order') || '').split(',').filter(Boolean).reverse()) {
          const [k, dir] = o.split('.');
          out = [...out].sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (dir === 'desc' ? -1 : 1));
        }
        const from = Number(url.searchParams.get('offset') || 0);
        out = out.slice(from, from + Math.min(1000, Number(url.searchParams.get('limit') || 1000)));
      } else if (req.method === 'POST') {
        const key = keys[table] || 'id', upsert = /merge-duplicates/.test(req.headers.prefer || '');
        out = (Array.isArray(sent) ? sent : [sent]).map((r) => {
          const row = key in r ? r : { [key]: db.nextId++, ...r };
          const at = rows.findIndex((x) => x[key] === row[key]);
          if (at >= 0 && !upsert) throw new Error(`duplicate key ${row[key]} in ${table}`);
          if (at >= 0) return Object.assign(rows[at], row);
          rows.push(row); return row;
        });
      } else if (req.method === 'PATCH') out = rows.filter(hit).map((r) => Object.assign(r, sent));
      else { out = rows.filter(hit); db.tables[table] = rows.filter((r) => !out.includes(r)); }
      if (/pgrst\.object/.test(req.headers.accept || '')) {
        return out.length === 1 ? answer(200, out[0]) : answer(406, { code: 'PGRST116', message: 'not one row', details: `The result contains ${out.length} rows` });
      }
      answer(req.method === 'POST' ? 201 : 200, out);
    } catch (e) { answer(400, { message: e.message, code: 'TEST' }); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.SUPABASE_KEY ||= 'test-not-a-key';
  db.close = () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  return db;
}
