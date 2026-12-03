import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cues, lines } from '../dist/youtube.js';

test('caption cues are unescaped twice and blank cues dropped', () => {
  const xml = '<transcript><text start="1.5" dur="2">I&amp;#39;m &amp;quot;here&amp;quot;\nnow</text><text start="3" dur="1"> </text></transcript>';
  assert.deepEqual(cues(xml), [{ start: 1.5, text: `I'm "here" now` }]);
});

test('lines break at a speaker change and otherwise every ~20 seconds', () => {
  const ls = lines([
    { start: 0, text: 'a' }, { start: 5, text: 'b' }, { start: 21, text: 'c' },
    { start: 22, text: '>> d' }, { start: 23, text: 'e' },
  ]);
  assert.deepEqual(ls, [{ start: 0, text: 'a b' }, { start: 21, text: 'c' }, { start: 22, text: '>> d e' }]);
});
