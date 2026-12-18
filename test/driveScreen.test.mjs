// What a drive_screen step becomes (src/handoff.ts normalizeKey, actionRow) and how the Pi's browser agent
// turns it into DevTools input (src/handoffAgent.ts cdpKey, scrollDelta).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeKey, actionRow, ownsHandoff, closesOnTheRow, queuedRefuses, askExpired, ASK_EXPIRE_MS, agentHint, unansweredOpenEnd } from '../dist/handoff.js';
import { cdpKey, scrollDelta } from '../dist/handoffAgent.js';

describe('normalizeKey', () => {
  test('named keys, letters, digits and punctuation pass; aliases become the one name', () => {
    for (const k of ['enter', 'down', 'pagedown', 'space', 'f5', 'a', '7', '/', '\\']) assert.equal(normalizeKey(k), k);
    assert.equal(normalizeKey('Return'), 'enter');
    assert.equal(normalizeKey('ArrowUp'), 'up');
    assert.equal(normalizeKey('esc'), 'escape');
  });
  test('modifiers come out in one fixed order, aliases resolved, repeats dropped', () => {
    assert.equal(normalizeKey('cmd+a'), 'cmd+a');
    assert.equal(normalizeKey('Shift+Command+Z'), 'cmd+shift+z');
    assert.equal(normalizeKey('alt+ctrl+left'), 'ctrl+option+left');
    assert.equal(normalizeKey('cmd+cmd+c'), 'cmd+c');
  });
  test('the plus key is written as the key it is on', () => {
    assert.equal(normalizeKey('cmd++'), 'cmd+=');
  });
  test('anything an agent could not press is refused', () => {
    assert.throws(() => normalizeKey(''), /unknown key/);
    assert.throws(() => normalizeKey('cmd'), /unknown key/);
    assert.throws(() => normalizeKey('hyper+a'), /unknown modifier/);
    assert.throws(() => normalizeKey('ab'), /unknown key/);
  });
});

describe('closesOnTheRow', () => {
  test('only a close of a drive no agent has claimed is ended on the row', () => {
    assert.equal(closesOnTheRow('close', 'new'), true);
    assert.equal(closesOnTheRow('close', 'open'), false);
    assert.equal(closesOnTheRow('look', 'new'), false);
  });
});

describe('queuedRefuses', () => {
  test('a queued handoff takes only a close; an open one takes everything', () => {
    for (const op of ['look', 'tap', 'type', 'key', 'scroll']) assert.equal(queuedRefuses(op, 'queued'), true);
    assert.equal(queuedRefuses('close', 'queued'), false);
    for (const op of ['look', 'tap', 'close']) assert.equal(queuedRefuses(op, 'open'), false);
  });
});

describe('askExpired', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  test('an ask open or queued with nothing done on it for ASK_EXPIRE_MS has expired', () => {
    for (const status of ['open', 'queued']) {
      assert.equal(askExpired({ status }, now - ASK_EXPIRE_MS, now), true);
      assert.equal(askExpired({ status }, now - 7 * 24 * 3_600_000, now), true);
      assert.equal(askExpired({ status }, now - ASK_EXPIRE_MS + 1000, now), false);
    }
  });
  test("a session's own drive, and an ask already ended, never expire as asks", () => {
    assert.equal(askExpired({ status: 'open', driver: 'session' }, 0, now), false);
    for (const status of ['done', 'cancelled', 'failed', 'new']) assert.equal(askExpired({ status }, 0, now), false);
  });
});

describe('actionRow', () => {
  test('tap variants are one kind with their details in params', () => {
    assert.deepEqual(actionRow('tap', { x: 0.1, y: 0.2 }), { kind: 'tap', x: 0.1, y: 0.2 });
    assert.deepEqual(actionRow('double_tap', { x: 0.1, y: 0.2 }), { kind: 'tap', x: 0.1, y: 0.2, params: { clicks: 2 } });
    assert.deepEqual(actionRow('right_tap', { x: 0.1, y: 0.2 }), { kind: 'tap', x: 0.1, y: 0.2, params: { button: 'right' } });
    assert.deepEqual(actionRow('tap', { x: 0.1, y: 0.2, modifiers: ['shift', 'Command'] }),
      { kind: 'tap', x: 0.1, y: 0.2, params: { modifiers: ['cmd', 'shift'] } });
  });
  test('a point outside the screenshot is refused', () => {
    assert.throws(() => actionRow('tap', { x: 1.2, y: 0.5 }), /fractions 0-1/);
    assert.throws(() => actionRow('hover', {}), /fractions 0-1/);
  });
  test('scroll defaults to down from the middle, most of a screen', () => {
    assert.deepEqual(actionRow('scroll', {}), { kind: 'scroll', x: 0.5, y: 0.5, params: { direction: 'down', amount: 0.8 } });
    assert.deepEqual(actionRow('scroll', { x: 0.3, y: 0.6, direction: 'up', amount: 3 }),
      { kind: 'scroll', x: 0.3, y: 0.6, params: { direction: 'up', amount: 3 } });
    assert.throws(() => actionRow('scroll', { direction: 'sideways' }), /direction/);
    assert.throws(() => actionRow('scroll', { amount: 0 }), /amount/);
    assert.throws(() => actionRow('scroll', { amount: 50 }), /amount/);
  });
  test('drag needs where it lets go', () => {
    assert.deepEqual(actionRow('drag', { x: 0.1, y: 0.1, x2: 0.9, y2: 0.5 }), { kind: 'drag', x: 0.1, y: 0.1, params: { x2: 0.9, y2: 0.5 } });
    assert.throws(() => actionRow('drag', { x: 0.1, y: 0.1 }), /x2/);
  });
  test('keys are stored normalized; text needs text', () => {
    assert.deepEqual(actionRow('key', { key: 'Shift+Cmd+Z' }), { kind: 'key', key: 'cmd+shift+z' });
    assert.throws(() => actionRow('type', {}), /text/);
  });
});

describe('scrollDelta', () => {
  const rect = { x: 100, y: 50, w: 1000, h: 800 };
  test('up and left are negative, measured in screens of the rect', () => {
    assert.deepEqual(scrollDelta(rect, 'down', 0.5), [0, 400]);
    assert.deepEqual(scrollDelta(rect, 'up', 2), [0, -1600]);
    assert.deepEqual(scrollDelta(rect, 'left', 0.1), [-100, 0]);
    assert.deepEqual(scrollDelta(rect, 'right', 1), [1000, 0]);
  });
});

describe('cdpKey', () => {
  test('a plain key types its character; a named key without text does not', () => {
    assert.deepEqual(cdpKey('a'), { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0, text: 'a' });
    assert.deepEqual(cdpKey('enter'), { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r' });
    assert.deepEqual(cdpKey('down'), { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 0 });
  });
  test('ctrl or cmd make it a shortcut with no text; shift capitalises a letter', () => {
    assert.deepEqual(cdpKey('ctrl+a'), { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    assert.deepEqual(cdpKey('cmd+shift+z'), { key: 'Z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 12 });
    assert.deepEqual(cdpKey('shift+a'), { key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 8, text: 'A' });
  });
  test('punctuation and function keys have their codes', () => {
    assert.equal(cdpKey('/').code, 'Slash');
    assert.equal(cdpKey('f12').windowsVirtualKeyCode, 123);
  });
});

describe('ownsHandoff', () => {
  const rows = [
    { id: 'mac-old', claude_session_id: 'conv-1' },
    { id: 'mac-new', claude_session_id: 'conv-1' },
    { id: 'pi-other', claude_session_id: 'conv-2' },
    { id: 'mac-nofile', claude_session_id: null },
  ];
  test('the session that asked may look at and close its ask', () => {
    assert.equal(ownsHandoff('close', 'mac-old', 'mac-old', []), true);
    assert.equal(ownsHandoff('look', 'mac-old', 'mac-old', []), true);
  });
  test('the same conversation under a new desk id after a resume or eviction still owns it', () => {
    assert.equal(ownsHandoff('close', 'mac-old', 'mac-new', rows), true);
    assert.equal(ownsHandoff('look', 'mac-old', 'mac-new', rows), true);
  });
  test('another conversation does not, nor rows with no conversation recorded', () => {
    assert.equal(ownsHandoff('close', 'mac-old', 'pi-other', rows), false);
    assert.equal(ownsHandoff('close', 'mac-nofile', 'mac-unknown', rows), false);
    assert.equal(ownsHandoff('close', 'mac-old', 'mac-unknown', rows), false);
  });
  test('only look and close; no session on either side owns nothing', () => {
    assert.equal(ownsHandoff('tap', 'mac-old', 'mac-old', rows), false);
    assert.equal(ownsHandoff('close', null, 'mac-old', rows), false);
    assert.equal(ownsHandoff('close', 'mac-old', undefined, rows), false);
  });
});

describe('agentHint', () => {
  test('a Mac screen that never answers points at the Mac', () => {
    assert.equal(agentHint('mac-screen'), 'is the Mac awake?');
    assert.equal(agentHint('mac-chrome'), 'is the Mac awake?');
  });
  test("the Pi's browser points at the Pi's data-http and at mac-chrome as the way through", () => {
    assert.match(agentHint('pi-browser'), /data-http.*Pi/);
    assert.match(agentHint('pi-browser'), /mac-chrome/);
  });
});

describe('unansweredOpenEnd', () => {
  test('ends the row failed with the timeout message', () => {
    const u = unansweredOpenEnd('open: no answer', 'pi', new Date('2026-12-07T12:15:53Z'));
    assert.equal(u.status, 'failed');
    assert.equal(u.error, 'open: no answer');
    assert.equal(u.updated_at, '2026-12-07T12:15:53.000Z');
  });
  test('claims the row, so the never-claimed sweep (claimed_by is null) does not report the same miss', () => {
    assert.equal(unansweredOpenEnd('x', 'raspberrypi').claimed_by, 'raspberrypi:unanswered');
  });
});
