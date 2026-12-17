// drive_screen open refuses a Terminal on the Mac's screen while the Mac can run a session (src/handoff.ts terminalRefusal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { terminalRefusal } from '../dist/handoff.js';

test('a Terminal on the Mac is refused while the Mac can start a session, pointing at transfer_session', () => {
  for (const app of ['Terminal', 'terminal', ' Terminal ', 'iTerm2', 'iTerm']) {
    const r = terminalRefusal('mac-screen', app, true);
    assert.ok(r, app);
    assert.match(r, /transfer_session/);
  }
});

test('a Terminal on the Mac is allowed when the Mac cannot start a session (login renewal from Fly)', () => {
  assert.equal(terminalRefusal('mac-screen', 'Terminal', false), null);
});

test('other apps and targets are untouched', () => {
  assert.equal(terminalRefusal('mac-screen', 'Messages', true), null);
  assert.equal(terminalRefusal('mac-screen', 'System Settings', true), null);
  assert.equal(terminalRefusal('mac-chrome', undefined, true), null);
  assert.equal(terminalRefusal('pi-browser', 'Terminal', true), null);
});
