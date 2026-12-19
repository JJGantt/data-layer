// A Mac handoff asked while the Mac is locked (src/handoff.ts screenLocked, failureIsError).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { screenLocked, failureIsError, MAC_LOCKED } from '../dist/handoff.js';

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
});
