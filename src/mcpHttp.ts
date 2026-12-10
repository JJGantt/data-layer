#!/usr/bin/env node
// THE SHARED DATA MCP. One long-running process per machine that every Claude session uses, over
// streamable HTTP on 127.0.0.1:27196, in place of the stdio copy (mcp.js) each session used to start.
// README § The shared data MCP has the setup; this is how it is built.
//
// This process is the small, stable FRONT, like mcpSupervisor.ts is for stdio: it owns the port, checks
// the Host header and the bearer token (DATA_MCP_TOKEN in .env), and proxies each request to a CHILD
// (mcpHttpChild.ts) on a private unix socket, which holds the MCP sessions. When a build rewrites
// dist/mcpServer.js it starts a new child, sends new requests to it once it is listening, and tells the
// old one to drain: calls in flight finish on the old code, and an open session's next request reaches
// the new child, which answers 404; Claude Code then initializes again, retries the call and re-reads
// tools/list, so new code and new tool descriptions reach every open session with no call lost.
//
// Each session's identity (caller.ts) arrives as headers from bin/mcp-headers, its headersHelper.
import { spawn, type ChildProcess } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, watch } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// .env beside dist/, for DATA_MCP_TOKEN (the child's own modules load the rest through client.ts).
try {
  for (const line of readFileSync(path.join(here, '..', '.env'), 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim();
  }
} catch { /* no .env: the environment must carry DATA_MCP_TOKEN, checked below */ }

const ops = createRequire(import.meta.url)('../ops_report.cjs');
ops.install({
  machine: process.env.OPS_MACHINE || (process.env.FLY_APP_NAME ? 'fly' : process.platform === 'darwin' ? 'mac' : 'pi'),
  service: 'data-mcp',
});

const PORT = Number(process.env.DATA_MCP_PORT || 27196);
const TOKEN = process.env.DATA_MCP_TOKEN || '';
const BEAT_S = 60;
const SETTLE_MS = 2000;
const CHILD = process.env.DATA_MCP_HTTP_CHILD || path.join(here, 'mcpHttpChild.js');
const WATCHED = process.env.DATA_MCP_WATCH || path.join(here, 'mcpServer.js');

if (!TOKEN) {
  console.error('DATA_MCP_TOKEN is unset: refusing to serve the data MCP unauthenticated');
  process.exit(2);
}

const runDir = mkdtempSync(path.join(os.tmpdir(), 'data-mcp-'));   // mode 0700: only this user reaches the sockets
interface Child { proc: ChildProcess; sock: string; ready: boolean; draining: boolean; startedAt: number }
let current: Child | null = null;
let starting: Child | null = null;
let seq = 0;
let quickExits = 0;

function startChild(): void {
  if (starting) { starting.draining = true; starting.proc.kill(); }   // a newer build superseded it
  const sock = path.join(runDir, `child-${++seq}.sock`);
  const proc = spawn(process.execPath, [CHILD, sock], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: process.env });
  const c: Child = { proc, sock, ready: false, draining: false, startedAt: Date.now() };
  starting = c;
  proc.on('message', (m: any) => {
    if (m?.type !== 'ready' || c !== starting) return;
    starting = null;
    c.ready = true;
    const old = current;
    current = c;
    if (old) { old.draining = true; old.proc.send({ type: 'drain' }, () => {}); }
    console.log(`[data-mcp-http] serving from child ${proc.pid}${old ? ` (was ${old.proc.pid}, draining)` : ''}`);
  });
  proc.on('exit', (code, signal) => {
    rmSync(sock, { force: true });
    if (c.draining) return;
    const how = signal || `code ${code}`;
    if (c === current) current = null;
    if (c === starting) starting = null;
    console.error(`[data-mcp-http] the server child exited by itself (${how}); starting another`);
    quickExits = Date.now() - c.startedAt < 5000 ? quickExits + 1 : 0;
    const delay = quickExits ? Math.min(30_000, 500 * 2 ** quickExits) : 0;
    setTimeout(() => { if (!current && !starting) startChild(); }, delay);
  });
}

function tokenOk(header: string | undefined): boolean {
  const offered = /^bearer /i.test(header || '') ? header!.slice(7) : '';
  const a = Buffer.from(offered), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

const hosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

function json(res: http.ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  if (!hosts.has(String(req.headers.host || '').toLowerCase())) return json(res, 421, { error: 'invalid host' });
  if (!tokenOk(req.headers.authorization)) return json(res, 401, { error: 'unauthorized' });
  const c = current;
  if (!c) return json(res, 503, { jsonrpc: '2.0', error: { code: -32000, message: 'the data MCP is starting; call again' }, id: null });
  const up = http.request({ socketPath: c.sock, method: req.method, path: req.url, headers: req.headers }, (ur) => {
    res.writeHead(ur.statusCode || 502, ur.headers);
    ur.pipe(res);
  });
  up.on('error', (e) => {
    if (!res.headersSent) {
      console.error(`[data-mcp-http] the server child did not answer ${req.method} ${req.url}: ${e.message}`);
      json(res, 502, { jsonrpc: '2.0', error: { code: -32603, message: 'the data MCP server restarted mid-call; call again' }, id: null });
    } else res.destroy();
  });
  res.on('close', () => { if (!up.destroyed) up.destroy(); });
  req.pipe(up);
});
server.on('error', (e) => { console.error(`[data-mcp-http] cannot listen on ${PORT}: ${e.message}`); process.exit(1); });

let settle: NodeJS.Timeout | undefined;
try {
  watch(path.dirname(WATCHED), (_ev, file) => {
    if (file !== path.basename(WATCHED)) return;
    clearTimeout(settle);
    settle = setTimeout(startChild, SETTLE_MS);
  });
} catch (e: any) { console.error(`[data-mcp-http] cannot watch ${WATCHED} for new builds: ${e.message}`); }

// Beats only while a request through this front reaches a child and comes back.
async function beat(): Promise<void> {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/healthz`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(10_000) });
    if (r.ok) ops.beat(BEAT_S);
    else console.error(`[data-mcp-http] /healthz answered ${r.status}`);
  } catch (e: any) {
    console.error(`[data-mcp-http] not answering on its own port: ${e?.message || e}`);
  }
}

function shutdown(): void {
  for (const c of [current, starting]) if (c) { c.draining = true; c.proc.kill(); }
  rmSync(runDir, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

startChild();
server.listen(PORT, '127.0.0.1', () => {
  setTimeout(beat, 5000);
  setInterval(beat, BEAT_S * 1000);
});
