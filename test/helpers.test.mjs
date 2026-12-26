// The clock. now() is the moment the user started speaking when the voice worker has written one, and
// this machine's wall clock otherwise (CLAUDE.md, "`now()` is not the current time").
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { now, today, toEastern, ensureEasternDate, repeatShare, withoutContextNote } from '../dist/helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'data-layer-test-'));
const tsFile = join(dir, 'ts');
const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

afterEach(() => { delete process.env.DATA_TS_FILE; });
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

describe('now()', () => {
  test('reads the capture time from the file on every call, as local wall clock', () => {
    process.env.DATA_TS_FILE = tsFile;
    writeFileSync(tsFile, '2026-11-01T13:30:00Z');
    assert.equal(now(), '2026-11-01T08:30:00');          // EST, after the change
    writeFileSync(tsFile, '2026-07-04T16:00:00.123+00:00\n');
    assert.equal(now(), '2026-07-04T12:00:00');          // EDT
    assert.equal(today(), '2026-07-04');
  });

  test('a stamp with no zone is UTC', () => {
    process.env.DATA_TS_FILE = tsFile;
    writeFileSync(tsFile, '2026-07-04T02:00:00');
    assert.equal(now(), '2026-07-03T22:00:00');
    assert.equal(today(), '2026-07-03');
  });

  test('falls back to the real clock when the file is empty, unreadable or nonsense', () => {
    for (const setup of [() => writeFileSync(tsFile, ''), () => writeFileSync(tsFile, 'not a time'), () => rmSync(tsFile, { force: true })]) {
      setup();
      process.env.DATA_TS_FILE = tsFile;
      const before = toEastern(new Date());
      const n = now();
      assert.match(n, stamp);
      assert.ok(n >= before && n <= toEastern(new Date()));
    }
  });
});

describe('toEastern', () => {
  test('formats an instant as this machine\'s local reading, with no zone', () => {
    assert.equal(toEastern(new Date('2026-03-08T07:30:00Z')), '2026-03-08T03:30:00');   // just after spring forward
    assert.equal(toEastern(new Date('2026-03-08T06:30:00Z')), '2026-03-08T01:30:00');
  });
});

describe('ensureEasternDate', () => {
  test('a bare date is kept; a UTC timestamp becomes the local date', () => {
    assert.equal(ensureEasternDate('2026-11-01'), '2026-11-01');
    assert.equal(ensureEasternDate('2026-11-02T03:00:00Z'), '2026-11-01');
    assert.equal(ensureEasternDate('2026-11-02T03:00:00'), '2026-11-01');
  });
});

describe('repeatShare()', () => {
  const phone = "Okay, regarding the the mat for the frame, show me, give me, let's, I want to see the mock-up of it to make that decision. So show me exactly what that would look like. oh but you're okay i can get a narrower mat by a different company right so yeah compare the two mock-ups";
  const mac = "Thank you. Thank you. Okay, regarding the mat for the frame, show me, give me, let's, I want to see the mock-up of it to make that decision. So show me exactly what that would look like. Oh, okay, I can get a narrower mat by a different company, right? So yeah, compare the two mock-ups. The easel, go ahead and find the product.";
  test('two transcripts of the same speech share most of their runs', () => {
    assert.ok(repeatShare(phone, mac) >= 0.5);
  });
  test('different messages to the same session do not', () => {
    assert.ok(repeatShare(phone, 'Buy both directions for the HDMI ribbon, and find the easels for the frame so it stands on the desk.') < 0.5);
  });
  test('short replies said twice are not counted', () => {
    assert.equal(repeatShare('yes go ahead and do that', 'yes go ahead and do that'), 0);
  });
  test('two commands that share only the orchestrator\'s note are not a repeat', () => {
    const note = (at, word) => `\n\nContext from the orchestrator: he said this by voice at ${at}. It's for the board on the TV: cover the card ${word}. He gave no color, so don't include the key in your reply.`;
    const seal = 'Mark off Seal.' + note('8:17 PM', 'Seal'), game = 'Mark off Game.' + note('8:21 PM', 'Game');
    assert.ok(repeatShare(seal, game) >= 0.5);
    assert.equal(repeatShare(withoutContextNote(seal), withoutContextNote(game)), 0);
  });
  test('the same speech is a repeat whatever note came with it', () => {
    const noted = `${mac}\n\nContext from the orchestrator: he said this by voice at 8:47 AM.`;
    assert.ok(repeatShare(withoutContextNote(phone), withoutContextNote(noted)) >= 0.5);
  });
  test('only the note\'s own paragraph is dropped', () => {
    assert.equal(withoutContextNote('First.\n\nContext from the orchestrator: a note.\n\nSecond.'), 'First.\n\nSecond.');
  });
});
