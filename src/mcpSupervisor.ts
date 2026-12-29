/**
 * THE DATA MCP RELOADS ITSELF. Every session, and the voice worker, starts `dist/mcp.js` once and keeps it
 * for its whole life, which can be days. Without this, a fix to any tool reaches a session only when it
 * restarts: a session started before a handoff rule changed kept the old rule (and the old tool
 * descriptions) for days, and each fix looked like it had not worked.
 *
 * So `dist/mcp.js` is only this supervisor. It runs the real server (`mcpServer.js`) as a child and pipes
 * the session's JSON-RPC lines through. When a build rewrites `mcpServer.js` (fs.watch, no polling), it
 * waits until no request is in flight, starts a fresh child, replays the session's `initialize` to it
 * (answered here, never forwarded), and tells the session `notifications/tools/list_changed`, so new tool
 * descriptions arrive too. Lines the session sends during the swap are held and sent to the new child.
 *
 * The supervisor itself is the one part that stays at the version it started with, so it is kept small
 * and is rarely worth changing. A child that dies on its own is restarted the same way, its in-flight
 * requests answered with an error; one that keeps dying is restarted with a growing delay.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, statSync, statfsSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

/** The id the replayed `initialize` carries, so its answer is recognised and kept from the session. */
export const REPLAY_ID = '__data_mcp_reload__';

export interface SuperviseOpts {
  /** The real server's script. */
  server: string;
  input: Readable;
  output: Writable;
  /** How long a build must be quiet before the new code is loaded: tsc writes many files. */
  settleMs?: number;
  /** Called with a line for each reload or restart, a warning when the session goes, and an error for each failure. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  /** Called once the session has gone (its end of `output` closed) and the supervisor has shut down. */
  onGone?: () => void;
}

/** Splits a stream into lines, calling `on` with each complete one. */
function lines(stream: Readable, on: (line: string) => void): void {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) on(line);
    }
  });
}

function parse(line: string): any {
  try { return JSON.parse(line); } catch { return null; }
}

/** What a SIGKILL's report adds on Linux, where the usual sender is the kernel out of memory: the memory, swap and
 * /tmp (memory too, on the Pi) at that moment. Empty where there is no meminfo. */
export function memoryNow(meminfo = '/proc/meminfo', tmp = '/tmp'): string {
  try {
    const text = readFileSync(meminfo, 'utf8');
    const mb = (k: string) => Math.round(Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1]) / 1024);
    const t = statfsSync(tmp);
    return `; ${mb('MemAvailable')} MB memory available, ${mb('SwapFree')} MB swap free, `
      + `${Math.round((t.blocks - t.bfree) * t.bsize / 2 ** 20)} MB in ${tmp}`;
  } catch { return ''; }
}

const key = (id: unknown) => JSON.stringify(id);

export function supervise(o: SuperviseOpts): { reload(): void; close(): void } {
  // Never stdout: that is the session's JSON-RPC channel. console.error is the ops report (mcp.ts).
  const log = o.log || ((level, msg) => level === 'error' ? console.error(`[data-mcp] ${msg}`)
    : level === 'warn' ? console.warn(`[data-mcp] ${msg}`) : process.stderr.write(`[data-mcp] ${msg}\n`));
  const settleMs = o.settleMs ?? 2000;
  let child: ChildProcess | null = null;
  let ready = false;            // the child is initialised and takes the session's lines
  let initReq: any = null;      // the session's initialize request, replayed to every later child
  let initialized: string | null = null;   // its notifications/initialized line, replayed after it
  const inflight = new Set<string>();       // ids of the session's requests the child has not answered
  const held: string[] = [];
  let reloadWanted = false;
  let closed = false;
  let quickExits = 0;
  let startedAt = 0;

  // The build the running child was started from. An event can arrive for a file that has not changed since
  // (macOS delivers one from just before the watch began), and reloading for it would drop a good server.
  let loaded: number | null = null;
  const built = (): number | null => { try { return statSync(o.server).mtimeMs; } catch { return null; } };

  const toSession = (msg: unknown) => o.output.write(JSON.stringify(msg) + '\n');

  function start(replay: boolean): void {
    startedAt = Date.now();
    loaded = built();
    const c = spawn(process.execPath, [o.server], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
    child = c;
    ready = !(replay && initReq);
    lines(c.stdout!, (line) => fromChild(c, line));
    c.stdin!.on('error', (e) => log('error', `writing to the server failed: ${e.message}`));
    c.on('exit', (code, signal) => {
      if (c !== child || closed) return;
      log('error', `the server exited by itself (${signal || `code ${code}`}${signal === 'SIGKILL' ? memoryNow() : ''}); restarting it`);
      // Its unanswered requests never will be: answer them, so the session is not left waiting.
      for (const id of inflight) toSession({ jsonrpc: '2.0', id: JSON.parse(id), error: { code: -32603, message: 'the data MCP server restarted mid-call; call again' } });
      inflight.clear();
      quickExits = Date.now() - startedAt < 5000 ? quickExits + 1 : 0;
      const delay = quickExits ? Math.min(30_000, 500 * 2 ** quickExits) : 0;
      ready = false;
      setTimeout(() => { if (!closed && child === c) start(true); }, delay);
    });
    if (replay && initReq) c.stdin!.write(JSON.stringify({ ...initReq, id: REPLAY_ID }) + '\n');
    else flush();
  }

  function flush(): void {
    ready = true;
    while (held.length && ready) child!.stdin!.write(held.shift()! + '\n');
  }

  function fromChild(c: ChildProcess, line: string): void {
    if (c !== child) return;
    const msg = parse(line);
    if (msg && msg.id === REPLAY_ID && !msg.method) {
      if (initialized) c.stdin!.write(initialized + '\n');
      flush();
      toSession({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      log('info', 'loaded the new build');
      return;
    }
    if (msg && !msg.method && msg.id !== undefined) inflight.delete(key(msg.id));
    o.output.write(line + '\n');
    if (reloadWanted && !inflight.size) reload();
  }

  function fromSession(line: string): void {
    const msg = parse(line);
    if (msg?.method === 'initialize' && msg.id !== undefined) initReq = msg;
    if (msg?.method === 'notifications/initialized') initialized = line;
    if (msg?.method && msg.id !== undefined) inflight.add(key(msg.id));
    if (ready && child) child.stdin!.write(line + '\n');
    else held.push(line);
  }

  function reload(): void {
    if (closed) return;
    if (inflight.size) { reloadWanted = true; return; }   // after the last answer
    reloadWanted = false;
    const old = child;
    child = null;
    ready = false;
    old?.kill();
    start(true);
  }

  let settle: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(path.dirname(o.server), (_ev, file) => {
      if (file !== path.basename(o.server)) return;
      clearTimeout(settle);
      // A file missing at that moment is still being written: its own event follows.
      settle = setTimeout(() => { const now = built(); if (now !== null && now !== loaded) reload(); }, settleMs);
    });
  } catch (e: any) { log('error', `cannot watch ${o.server} for new builds: ${e.message}`); }

  lines(o.input, fromSession);
  o.input.on('end', () => close());
  // A session that exits closes its end of the pipe, sometimes before its stdin 'end' arrives here; a
  // write in that gap (a reload's list_changed, a late answer) fails with EPIPE. The session is gone, so
  // that is an exit, counted as an occurrence. Any other write failure is an error.
  o.output.on('error', (e: NodeJS.ErrnoException) => {
    if (closed) return;
    if (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED') log('warn', `the session closed its pipe (${e.code}); shutting down`);
    else log('error', `writing to the session failed: ${e.message}`);
    close();
    o.onGone?.();
  });

  function close(): void {
    if (closed) return;
    closed = true;
    clearTimeout(settle);
    watcher?.close();
    child?.kill();
  }

  start(false);
  return { reload, close };
}
