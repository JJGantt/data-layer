// The data MCP supervisor (src/mcpSupervisor.ts): a session's lines reach the server, and a new build is
// loaded into a running session without the session seeing anything but list_changed.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { chmodSync, copyFileSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { supervise, memoryNow, REPLAY_ID } from '../dist/mcpSupervisor.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fakeMcpServer.mjs');

// Closed after every test, passed or failed: one left open keeps its server, and this file, running for good.
const open = [];
afterEach(() => { for (const h of open.splice(0)) h.close(); });

function harness(opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcpsup-'));
  const server = path.join(dir, 'mcpServer.mjs');
  copyFileSync(fixture, server);
  const input = new PassThrough(), output = new PassThrough();
  const seen = [], waiters = [];
  let buf = '';
  output.setEncoding('utf8');
  output.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      seen.push(m);
      for (const w of [...waiters]) if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    }
  });
  const logs = [];
  const s = supervise({ server, input, output, settleMs: 100, log: (level, msg) => logs.push([level, msg]), ...opts });
  const send = (m) => input.write(JSON.stringify(m) + '\n');
  const next = (match) => new Promise((resolve) => {
    const hit = seen.find(match);
    if (hit) { seen.splice(seen.indexOf(hit), 1); return resolve(hit); }
    waiters.push({ match, resolve });
  });
  const call = (id, method) => { send({ jsonrpc: '2.0', id, method }); return next((m) => m.id === id); };
  const init = async () => {
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    await next((m) => m.id === 0);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  };
  const h = { s, server, send, call, next, init, seen, logs, outputStream: output, close: () => { s.close(); input.end(); } };
  open.push(h);
  return h;
}

test('passes calls through and answers with the server', async () => {
  const h = harness();
  await h.init();
  const r = await h.call(1, 'who');
  assert.equal(r.result.inits, 1);
  assert.equal(r.result.initialized, 1);
});

test('a reload replays initialize to a new server, hides its answer and announces list_changed', async () => {
  const h = harness();
  await h.init();
  const before = (await h.call(1, 'who')).result.pid;
  h.s.reload();
  await h.next((m) => m.method === 'notifications/tools/list_changed');
  const after = (await h.call(2, 'who')).result;
  assert.notEqual(after.pid, before);
  assert.equal(after.inits, 1, 'the new server was initialised once, by the replay');
  assert.equal(after.initialized, 1, 'and told initialized');
  assert.ok(!h.seen.some((m) => m.id === REPLAY_ID), 'the replayed answer never reaches the session');
});

test('a line sent during the swap is held and answered by the new server', async () => {
  const h = harness();
  await h.init();
  const before = (await h.call(1, 'who')).result.pid;
  h.s.reload();
  const r = await h.call(2, 'who');
  assert.notEqual(r.result.pid, before);
});

test('a reload waits for the call in flight, which the old server answers', async () => {
  const h = harness();
  await h.init();
  const before = (await h.call(1, 'who')).result.pid;
  const slow = h.call(2, 'slow');
  h.s.reload();
  assert.equal((await slow).result.pid, before);
  await h.next((m) => m.method === 'notifications/tools/list_changed');
  assert.notEqual((await h.call(3, 'who')).result.pid, before);
});

test('a new build on disk is loaded by itself', async () => {
  const h = harness();
  await h.init();
  const before = (await h.call(1, 'who')).result.pid;
  copyFileSync(fixture, h.server);
  // Touched until it is noticed: macOS can drop a file event that comes just after the watch starts.
  const touch = () => { const t = new Date(); utimesSync(h.server, t, t); };
  touch();
  const again = setInterval(touch, 2000);
  await h.next((m) => m.method === 'notifications/tools/list_changed').finally(() => clearInterval(again));
  assert.notEqual((await h.call(2, 'who')).result.pid, before);
});

test('a file event with no new build behind it reloads nothing', async () => {
  const h = harness();
  await h.init();
  const before = (await h.call(1, 'who')).result.pid;
  chmodSync(h.server, 0o755);   // an event, the same build
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await h.call(2, 'who')).result.pid, before);
});

test('a server that dies is restarted, its unanswered call answered with an error and reported', async () => {
  const h = harness();
  await h.init();
  const before = (await h.call(1, 'who')).result.pid;
  const r = await h.call(2, 'die');
  assert.match(r.error.message, /restarted/);
  assert.ok(h.logs.some(([l]) => l === 'error'));
  await h.next((m) => m.method === 'notifications/tools/list_changed');
  assert.notEqual((await h.call(3, 'who')).result.pid, before);
});

test('a session that closes its pipe shuts the supervisor down as an occurrence, not a crash', async () => {
  let gone = 0;
  const h = harness({ onGone: () => { gone++; } });
  await h.init();
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  h.outputStream.emit('error', epipe);
  assert.equal(gone, 1);
  assert.deepEqual(h.logs.filter(([l]) => l !== 'info'), [['warn', 'the session closed its pipe (EPIPE); shutting down']]);
  h.outputStream.emit('error', epipe);   // a second failed write after shutdown changes nothing
  assert.equal(gone, 1);
});

test('any other failure writing to the session is reported as an error', async () => {
  const h = harness();
  await h.init();
  h.outputStream.emit('error', Object.assign(new Error('write EIO'), { code: 'EIO' }));
  assert.deepEqual(h.logs.filter(([l]) => l !== 'info'), [['error', 'writing to the session failed: write EIO']]);
});

test("a SIGKILL's report carries the memory state, and nothing where there is none to read", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcpsup-'));
  const meminfo = path.join(dir, 'meminfo');
  writeFileSync(meminfo, 'MemTotal:  4146176 kB\nMemAvailable:  1048576 kB\nSwapFree:   56320 kB\n');
  assert.match(memoryNow(meminfo, dir), /^; 1024 MB memory available, 55 MB swap free, \d+ MB in /);
  assert.equal(memoryNow(path.join(dir, 'missing'), dir), '');
});
