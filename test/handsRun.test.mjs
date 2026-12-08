import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// A stand-in for the hands binary: sleeps when asked to, fails with a message, or answers.
const dir = await mkdtemp(path.join(tmpdir(), 'hands-'));
const bin = path.join(dir, 'hands');
await writeFile(bin, '#!/bin/sh\n[ "$1" = slow ] && sleep 5\n[ "$1" = bad ] && { echo "no such thing" >&2; exit 1; }\necho ok\n');
await chmod(bin, 0o755);
process.env.HANDS_BIN = bin;
const { hands } = await import('../dist/handoffAgent.js');

test('hands: a run killed by its timeout says it timed out', async () => {
  await assert.rejects(hands(['slow', '1', '2'], undefined, 300), /hands slow 1 2 timed out after 0.3 s and was killed/);
});

test('hands: a failing run keeps its own error', async () => {
  await assert.rejects(hands(['bad']), /no such thing/);
});

test('hands: a run that succeeds answers with its output', async () => {
  assert.equal(await hands(['fine']), 'ok\n');
});
