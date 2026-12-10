// WHO IS CALLING the data MCP: the desk session, its claude process and its working directory.
//
// Over stdio the server is the session's own child, so all three are this process's: $HUB_SESSION_ID
// (set by the desk launchers), the parent pid, and the cwd it was started in. The shared HTTP server
// (mcpHttp.ts) is one process for every session on the machine, so there the answers come from the
// request: bin/mcp-headers, which Claude Code runs as a child of each session's claude process,
// sends them as headers, and the HTTP child runs each request inside `withCaller`.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Caller {
  /** The desk session's row id ($HUB_SESSION_ID), or null for a session no launcher started. */
  hubSessionId: string | null;
  /** The pid of the claude process. */
  pid: number | null;
  /** The session's working directory. */
  cwd: string | null;
}

const store = new AsyncLocalStorage<Caller>();

export function withCaller<T>(caller: Caller, fn: () => T): T {
  return store.run(caller, fn);
}

/** Read from request headers, as bin/mcp-headers sends them. */
export function callerFromHeaders(h: Record<string, string | string[] | undefined>): Caller {
  const one = (k: string) => { const v = h[k]; return String(Array.isArray(v) ? v[0] : v ?? '').trim(); };
  const pid = Number(one('x-session-pid'));
  return {
    hubSessionId: one('x-hub-session-id') || null,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    cwd: one('x-session-cwd') || null,
  };
}

export function callerSessionId(): string | null {
  const c = store.getStore();
  return c ? c.hubSessionId : process.env.HUB_SESSION_ID || null;
}

export function callerPid(): number | null {
  const c = store.getStore();
  return c ? c.pid : process.ppid;
}

export function callerCwd(): string | null {
  const c = store.getStore();
  return c ? c.cwd : process.cwd();
}
