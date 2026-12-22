// The stdio data MCP when the process reading its answers is gone. Run after `tsc`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchStdout } from '../dist/stdoutGone.js';

function run(t, ...codes) {
  const seen = { warn: [], error: [], exits: [] };
  for (const k of ['warn', 'error']) t.mock.method(console, k, (m) => seen[k].push(m));
  const out = new EventEmitter();
  watchStdout(out, (c) => seen.exits.push(c));
  for (const code of codes) out.emit('error', Object.assign(new Error(`write ${code}`), { code }));
  return seen;
}

test('a reader that has gone is one occurrence and a clean exit, however many writes fail', (t) => {
  assert.deepEqual(run(t, 'EPIPE', 'EPIPE'), { warn: ["[data-mcp] the server's reader closed its pipe (EPIPE); shutting down"], error: [], exits: [0] });
});

test('any other write failure is an error', (t) => {
  assert.deepEqual(run(t, 'EIO'), { warn: [], error: ['[data-mcp] writing an answer failed: write EIO'], exits: [1] });
});
