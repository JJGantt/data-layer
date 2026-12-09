import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A package laid out like this one: dist/client.js with .env one level up.
function pkg(envText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-env-'));
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.copyFileSync(new URL('../dist/client.js', import.meta.url), path.join(dir, 'dist/client.js'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.symlinkSync(path.resolve(new URL('../node_modules', import.meta.url).pathname), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, '.env'), envText);
  return dir;
}
const read = (dir, env) => execFileSync(process.execPath, ['--input-type=module', '-e',
  `await import(${JSON.stringify(path.join(dir, 'dist/client.js'))}); console.log(JSON.stringify([process.env.SUPABASE_KEY, process.env.OTHER]))`],
  { env: { PATH: process.env.PATH, ...env } }).toString().trim();

test('the key in .env wins over one in the environment, so a rotation reaches a long-running session', () => {
  const dir = pkg('SUPABASE_KEY=from-file\nOTHER=file-other\n');
  assert.deepEqual(JSON.parse(read(dir, { SUPABASE_KEY: 'stale-env', OTHER: 'env-other' })), ['from-file', 'env-other']);
});

test('without .env the environment key is used', () => {
  const dir = pkg('');
  fs.rmSync(path.join(dir, '.env'));
  assert.deepEqual(JSON.parse(read(dir, { SUPABASE_KEY: 'env-key' })), ['env-key', null]);
});
