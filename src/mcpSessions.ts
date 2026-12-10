// The MCP sessions of the shared HTTP data server (mcpHttp.ts), inside its child process.
//
// Each connected Claude process is one MCP session with its own Server (createServer) and transport.
// Every request runs inside `withCaller`, read from that request's headers (bin/mcp-headers), so tools
// that act for "this session" (follow_up's gate, request_handoff, publish_report, end_session on
// itself) see the session that called rather than this shared process.
//
// - A request for a session this process does not know is answered 404. That is what a client sees
//   after a new build swaps the child (or a restart); Claude Code answers it by initializing again,
//   retrying the call and re-reading tools/list, so the new code and its tool descriptions reach every
//   open session without breaking any.
// - A session whose client is gone (no request and no open GET stream for IDLE_MS) is closed, so the
//   map cannot grow without end; a client that was only quiet comes back through the same 404 path.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { callerFromHeaders, withCaller } from './caller.js';

export const IDLE_MS = 10 * 60_000;

interface Session { transport: StreamableHTTPServerTransport; server: Server; last: number; streams: number }

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

export function mcpSessions(createServer: () => Server) {
  const sessions = new Map<string, Session>();
  let inflight = 0;
  const idleWaiters: (() => void)[] = [];
  /** Resolves once no POST is in flight: what a draining child waits for before it exits. */
  const whenIdle = () => new Promise<void>((r) => (inflight ? idleWaiters.push(r) : r()));

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = callerFromHeaders(req.headers);
    const sid = req.headers['mcp-session-id'];
    if (sid) {
      const s = sessions.get(String(sid));
      if (!s) return send(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      s.last = Date.now();
      if (req.method === 'GET') {
        s.streams++;
        res.on('close', () => { s.streams--; s.last = Date.now(); });
        return withCaller(caller, () => s.transport.handleRequest(req, res));
      }
      return counted(res, () => withCaller(caller, () => s.transport.handleRequest(req, res)));
    }
    if (req.method !== 'POST') return send(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'no session' }, id: null });

    const server = createServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { sessions.set(id, { transport, server, last: Date.now(), streams: 0 }); },
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    await server.connect(transport);
    await counted(res, () => withCaller(caller, () => transport.handleRequest(req, res)));
    if (!transport.sessionId) await server.close();   // not an initialize: nothing to keep
  }

  /** A POST counts as in flight until its response has gone, which is what a drain waits for. */
  async function counted(res: ServerResponse, fn: () => Promise<void>): Promise<void> {
    inflight++;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (--inflight === 0) idleWaiters.splice(0).forEach((r) => r());
    };
    res.on('close', finish);
    try { await fn(); } finally { if (res.writableEnded || res.destroyed) finish(); }
  }

  function sweep(now = Date.now()): number {
    let n = 0;
    for (const [id, s] of sessions) {
      if (s.streams > 0 || now - s.last < IDLE_MS) continue;
      sessions.delete(id);
      s.server.close().catch((e) => console.error(`[data-mcp-http] closing idle session ${id}: ${e?.message || e}`));
      n++;
    }
    return n;
  }

  async function closeAll(): Promise<void> {
    for (const s of sessions.values()) await s.server.close().catch(() => {});
    sessions.clear();
  }

  return { handle, sweep, closeAll, whenIdle, sessions, inflight: () => inflight };
}
