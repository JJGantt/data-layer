// The shared HTTP data MCP: caller identity (caller.ts), the per-session handling (mcpSessions.ts) and
// the front (mcpHttp.ts): its gates, and a new build swapping in a new child without losing a call.
// The front runs for real against test/fixtures/mcpHttpStubChild.mjs, watching a temp file in place of
// dist/mcpServer.js so the test never reloads a live session's server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callerCwd, callerFromHeaders, callerPid, callerSessionId, withCaller } from '../dist/caller.js';
import { IDLE_MS, mcpSessions } from '../dist/mcpSessions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };

test('caller: headers inside a request, this process outside one', () => {
  const c = callerFromHeaders({ 'x-hub-session-id': 's-abc', 'x-session-pid': '4242', 'x-session-cwd': '/Users/x/repos/status-hub' });
  assert.deepEqual(c, { hubSessionId: 's-abc', pid: 4242, cwd: '/Users/x/repos/status-hub' });
  withCaller(c, () => {
    assert.equal(callerSessionId(), 's-abc');
    assert.equal(callerPid(), 4242);
    assert.equal(callerCwd(), '/Users/x/repos/status-hub');
  });
  // A request from a session no launcher started: no session, and never this process's own variable.
  const none = callerFromHeaders({ 'x-hub-session-id': '', 'x-session-pid': 'junk' });
  process.env.HUB_SESSION_ID = 's-server-env';
  try {
    withCaller(none, () => { assert.equal(callerSessionId(), null); assert.equal(callerPid(), null); });
    assert.equal(callerSessionId(), 's-server-env');   // stdio: the session's own child
    assert.equal(callerPid(), process.ppid);
    assert.equal(callerCwd(), process.cwd());
  } finally { delete process.env.HUB_SESSION_ID; }
});

// ---- a client over raw HTTP ----
let PORT = 27480;
function client(port, token = 'tok') {
  const base = { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  const post = async (body, h = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { ...base, ...h }, body: JSON.stringify(body) });
    const t = await r.text();
    const line = t.split('\n').find((l) => l.startsWith('data: '));
    let json = null;
    try { json = JSON.parse(line ? line.slice(6) : t); } catch {}
    return { status: r.status, json, sid: r.headers.get('mcp-session-id') };
  };
  return {
    post,
    async open(extra = {}) {
      const r = await post(INIT, extra);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const h = { ...extra, 'mcp-session-id': r.sid, 'mcp-protocol-version': '2025-06-18' };
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, h);
      return h;
    },
    async call(h, name, id = 9) {
      const r = await post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }, h);
      return { status: r.status, out: r.status === 200 ? JSON.parse(r.json.result.content[0].text) : r.json };
    },
  };
}

test('sessions: each request runs as the caller it names; unknown sessions are 404; idle ones are swept', async () => {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const mcp = mcpSessions(() => {
    const s = new Server({ name: 's', version: '1' }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'who', inputSchema: { type: 'object' } }] }));
    s.setRequestHandler(CallToolRequestSchema, async () => {
      await new Promise((r) => setTimeout(r, 20));   // the answer comes after an await: identity must survive it
      return { content: [{ type: 'text', text: JSON.stringify({ caller: callerSessionId(), cwd: callerCwd() }) }] };
    });
    return s;
  });
  const port = ++PORT;
  const srv = http.createServer((q, s) => mcp.handle(q, s));
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  try {
    const c = client(port);
    const a = await c.open({ 'x-hub-session-id': 's-aaa', 'x-session-cwd': '/r/one' });
    const b = await c.open({ 'x-hub-session-id': 's-bbb', 'x-session-cwd': '/r/two' });
    const [ra, rb] = await Promise.all([c.call(a, 'who'), c.call(b, 'who')]);
    assert.deepEqual(ra.out, { caller: 's-aaa', cwd: '/r/one' });
    assert.deepEqual(rb.out, { caller: 's-bbb', cwd: '/r/two' });
    assert.equal((await c.call({ 'mcp-session-id': 'gone', 'mcp-protocol-version': '2025-06-18' }, 'who')).status, 404);
    assert.equal(mcp.sessions.size, 2);
    const [sa, sb] = [...mcp.sessions.values()];
    const later = Date.now() + IDLE_MS + 1;
    sb.streams = 1;   // an open GET stream: its client is alive
    assert.equal(mcp.sweep(later), 1);
    assert.ok(!([...mcp.sessions.values()].includes(sa)));
  } finally { srv.close(); srv.closeAllConnections(); await mcp.closeAll(); }
});

function startFront(port, watch) {
  const proc = spawn(process.execPath, [path.join(here, '..', 'dist', 'mcpHttp.js')], {
    env: { ...process.env, DATA_MCP_PORT: String(port), DATA_MCP_TOKEN: 'tok', DATA_MCP_WATCH: watch,
      DATA_MCP_HTTP_CHILD: path.join(here, 'fixtures', 'mcpHttpStubChild.mjs'), OPS_URLS: '', OPS_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const until = (re, ms = 10_000) => new Promise((ok, no) => {
    const t0 = Date.now();
    const check = () => re.test(log) ? ok() : Date.now() - t0 > ms ? no(new Error(`no ${re} in:\n${log}`)) : setTimeout(check, 50);
    check();
  });
  return { proc, until, log: () => log };
}

test('front: gates, then a new build swaps the child with no call lost', async () => {
  const port = ++PORT;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcphttp-test-'));
  const watch = path.join(dir, 'mcpServer.js');
  writeFileSync(watch, '1');
  const f = startFront(port, watch);
  try {
    await f.until(/serving from child/);
    const c = client(port);
    assert.equal((await c.post(INIT, { authorization: 'Bearer nope' })).status, 401);
    const host = await new Promise((r) => http.get({ host: '127.0.0.1', port, path: '/healthz', headers: { authorization: 'Bearer tok', host: 'evil.example' } }, (res) => { res.resume(); r(res.statusCode); }));
    assert.equal(host, 421);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { authorization: 'Bearer tok' } })).status, 200);

    const h = await c.open({ 'x-hub-session-id': 's-front' });
    const first = await c.call(h, 'who');
    assert.equal(first.out.caller, 's-front');

    // A slow call in flight when the build lands finishes on the old child.
    const slow = c.call(h, 'slow', 10);
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(watch, '2');
    await f.until(/draining/);
    const done = await slow;
    assert.equal(done.status, 200);
    assert.equal(done.out.pid, first.out.pid);

    // The open session's next request reaches the new child, which does not know it: 404, as Claude Code
    // expects after a restart. A new initialize lands on the new child.
    assert.equal((await c.call(h, 'who', 11)).status, 404);
    const h2 = await c.open({ 'x-hub-session-id': 's-front' });
    const after = await c.call(h2, 'who', 12);
    assert.notEqual(after.out.pid, first.out.pid);
    assert.equal(after.out.caller, 's-front');
  } finally { f.proc.kill('SIGTERM'); }
});
