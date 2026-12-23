// What `hands type` and the live screen press for a text (hands/typing.swift): the real key for each
// character, never key code 0 (the "a" key) carrying it, which NoMachine reads as "a". Needs the built
// helper, so it runs on the Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const bin = process.env.HANDS_REAL || fileURLToPath(new URL('../hands/bin/hands', import.meta.url));
const skip = process.platform !== 'darwin' || !existsSync(bin);
const plan = (s) => execFileSync(bin, ['typeplan'], { input: s, encoding: 'utf8' }).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('each letter, digit and symbol is its own key, with Shift where a keyboard needs it', { skip }, () => {
  assert.deepEqual(plan('T7k!a ').map((k) => [k.code, k.shift]), [[17, true], [26, false], [40, false], [18, true], [0, false], [49, false]]);
});

test('every printable character has a key of its own', { skip }, () => {
  const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
  const got = plan(all);
  assert.equal(got.map((k) => k.text).join(''), all);
  assert.deepEqual(got.filter((k) => k.code === 0).map((k) => k.text).sort(), ['A', 'a']);
  assert.ok(got.every((k) => k.keyed));   // pressed as keys, with no text set on the event
  assert.equal(new Set(got.map((k) => `${k.code}/${k.shift}`)).size, 95);
});

test('what no key types, and a long text, still arrives whole as text', { skip }, () => {
  assert.equal(plan('hé👍').map((k) => k.text).join(''), 'hé👍');
  const long = 'Long message. '.repeat(60);
  const got = plan(long);
  assert.equal(got.map((k) => k.text).join(''), long);
  assert.ok(got.length < 50);
});
