// A Mac handoff asked while the Mac is locked (src/handoff.ts screenLocked, failureIsError).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { screenLocked, failureIsError, openFailure, MAC_LOCKED } from '../dist/handoff.js';

describe('a locked Mac', () => {
  test('ioreg says whether the console session is locked', () => {
    assert.equal(screenLocked('    | "IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes,"kCGSSessionOnConsoleKey"=Yes})'), true);
    assert.equal(screenLocked('    | "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=No})'), false);
    assert.equal(screenLocked('    | "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes})'), false);
    assert.equal(screenLocked(''), false);
  });
  test('a handoff failed for a locked Mac is not an error; every other failure is', () => {
    assert.equal(failureIsError(`could not screenshot mac-screen: ${MAC_LOCKED}`), false);
    assert.equal(failureIsError('could not screenshot mac-screen: Command failed: /usr/sbin/screencapture\ncould not create image from rect\n'), true);
    assert.equal(failureIsError('could not screenshot mac-chrome: hands screen timed out'), true);
  });
  test('opening a drive on a locked Mac tells the session why and is counted, not raised', () => {
    const e = openFailure(`could not screenshot mac-screen: ${MAC_LOCKED}`);
    assert.equal(e.name, 'ValidationError');
    assert.ok(e.message.includes(MAC_LOCKED));
    assert.equal(openFailure('not opened: he is using the Mac').name, 'ValidationError');
    assert.equal(openFailure('could not screenshot mac-screen: could not create image from rect').name, 'Error');
  });
});
