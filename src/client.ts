import { createClient, SupabaseClient } from '@supabase/supabase-js';
import ws from 'ws';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// The service_role key comes from the environment, never from source: it bypasses RLS entirely
// (full read/write on every table), so a copy in source would be a copy in every clone and fork.
//
// Callers that set it themselves (the Fly app via secrets, the worker via its own .env, the MCP via
// its launch config) pass it in the environment. For everything else, this reads the gitignored .env
// beside the package, so `node -e` one-liners and local scripts work without exporting anything by
// hand.
//
// The key in .env wins over one in the environment. A running session's data MCP is started once and
// keeps its environment for days, but its server process is replaced on every build (mcpSupervisor.ts),
// so with the file winning a key rotation reaches it at the next build instead of breaking it.
const FILE_WINS = new Set(['SUPABASE_KEY']);
function loadDotEnv(): void {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/client.js at runtime, src/client.ts under ts-node — .env sits one level up from either.
    for (const p of [join(here, '..', '.env'), join(here, '..', '..', '.env')]) {
      let text: string;
      try { text = readFileSync(p, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq < 1) continue;
        const k = t.slice(0, eq).trim();
        // Otherwise never clobber a value the caller set deliberately.
        if (FILE_WINS.has(k) || !(k in process.env)) process.env[k] = t.slice(eq + 1).trim();
      }
      return;
    }
  } catch { /* no .env is fine when the environment already carries the values */ }
}
loadDotEnv();

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://felyggqjjhltwokdfhop.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY;

let _client: SupabaseClient | null = null;

export function getClient(): SupabaseClient {
  if (!SUPABASE_KEY) {
    // Fail loudly rather than constructing a client that 401s on every call and looks like a
    // network problem.
    throw new Error(
      'SUPABASE_KEY is not set. Put it in data-layer/.env (gitignored) or export it before running.',
    );
  }
  if (!_client) _client = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false },
    realtime: { transport: ws as any },
  });
  return _client;
}

const WRITES_AND_READS = new Set(['select', 'insert', 'update', 'upsert', 'delete']);
let _strict: SupabaseClient | null = null;

/**
 * The same client, with every query made through `from()` or `rpc()` THROWING when Supabase answers with
 * an error. The plain client returns `{ data: null, error }`, and a caller that reads only `data` then
 * takes a failed write for a finished one, or a failed read for "nothing there". The modules behind the
 * life-data tools use this one, so a failure there reaches the tool handler (which reports it) whether or
 * not the call site checks.
 */
export function strictClient(): SupabaseClient {
  return (_strict ??= strict(getClient()));
}

/** `c` with every `from()` and `rpc()` query set to throw on an error answer. */
export function strict<T extends object>(c: T): T {
  return new Proxy(c as any, {
    get(t: any, k) {
      if (k === 'from') return (table: string) => {
        const qb: any = t.from(table);
        return new Proxy(qb, { get(q, m) {
          const v = q[m];
          return typeof m === 'string' && WRITES_AND_READS.has(m) ? (...a: any[]) => v.apply(q, a).throwOnError()
            : typeof v === 'function' ? v.bind(q) : v;
        } });
      };
      if (k === 'rpc') return (...a: any[]) => (t.rpc as any)(...a).throwOnError();
      const v = (t as any)[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  }) as T;
}
