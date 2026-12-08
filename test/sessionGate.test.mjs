// Which sessions another session may send words into: only one mid-turn, unless Jared named it.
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
  test('a session is refused an idle or parked session, and told to read it instead', () => {
    for (const t of [idle, parked]) {
      const v = sessionMayMessage(t, { caller: 'mac-9' });
      assert.equal(v.ok, false);
      assert.match(v.reason, /read_session/);
    }
    assert.match(sessionMayMessage(parked, { caller: 'mac-9' }).reason, /parked/);
    assert.match(sessionMayMessage(idle, { caller: 'mac-9' }).reason, /idle/);
  });
  test('Jared naming the session lets it through', () => {
    assert.equal(sessionMayMessage(parked, { caller: 'mac-9', jaredAsked: true }).ok, true);
  });
  test('a session may always address itself', () => {
    assert.equal(sessionMayMessage({ ...parked, id: 'mac-9' }, { caller: 'mac-9' }).ok, true);
  });
});
