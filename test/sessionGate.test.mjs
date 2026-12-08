// When a session may send words into another: freely to one mid-turn, otherwise only with a stated wake_reason.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { sessionMayMessage } from '../dist/sessionGate.js';

const working = { id: 'mac-1', status: 'resident', working: true };
const idle = { id: 'mac-2', status: 'resident', working: false };
const parked = { id: 'mac-3', status: 'evicted', working: false };

describe('sessionMayMessage', () => {
  test('the orchestrator and Jared (no calling session) reach any session', () => {
    for (const t of [working, idle, parked]) assert.equal(sessionMayMessage(t, { caller: null }).ok, true);
  });
  test('a session reaches a session that is mid-turn', () => {
    assert.equal(sessionMayMessage(working, { caller: 'mac-9' }).ok, true);
  });
  test('without a wake_reason, an idle or parked session is not woken, and the caller is told to read it instead', () => {
    for (const t of [idle, parked]) {
      const v = sessionMayMessage(t, { caller: 'mac-9' });
      assert.equal(v.ok, false);
      assert.match(v.reason, /read_session/);
    }
    assert.match(sessionMayMessage(parked, { caller: 'mac-9' }).reason, /parked/);
    assert.match(sessionMayMessage(idle, { caller: 'mac-9' }).reason, /idle/);
  });
  test('a stated wake_reason wakes it anyway, and is passed back to be logged', () => {
    const v = sessionMayMessage(parked, { caller: 'mac-9', wakeReason: 'Jared named it' });
    assert.equal(v.ok, true);
    assert.equal(v.woke, 'Jared named it');
    assert.equal(sessionMayMessage(parked, { caller: 'mac-9', wakeReason: '  ' }).ok, false);
  });
  test('a session may always address itself', () => {
    assert.equal(sessionMayMessage({ ...parked, id: 'mac-9' }, { caller: 'mac-9' }).ok, true);
  });
});
