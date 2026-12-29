// Bringing his Chrome to the front for a mac-chrome handoff (src/handoffAgent.ts raiseToFront, chromeWindow):
// the raise is checked, an app holding the front is got past through LaunchServices, a Chrome that cannot
// be raised refuses the step, and a Chrome with no window on screen is given one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { raiseToFront, chromeWindow, alreadyUp, appNameIn, chromeAddress, chromeWins } from '../dist/handoffAgent.js';
import { NOT_REACHED, scriptFailure } from '../dist/handoffFront.js';

/** A Mac whose front app is `front`; `refuse` is how many raises are ignored (an app at a password prompt). */
function mac({ front = 100, refuse = 0, unstickWorks = true } = {}) {
  const log = [];
  let holder = front, refused = 0, unstuck = false;
  return {
    log,
    async raise(pid) {
      log.push(`raise ${pid}`);
      if (refused < refuse && !(unstuck && unstickWorks)) { refused++; return; }
      holder = pid;
    },
    async front() { return holder; },
    async unstick() { log.push('unstick'); unstuck = true; if (unstickWorks) holder = 1; },
    async sleep() {},
  };
}

test('a raise that takes is not retried', async () => {
  const m = mac();
  assert.equal(await raiseToFront(22508, m), 'raised');
  assert.deepEqual(m.log, ['raise 22508']);
});

test('an app keeping the front (Terminal at a sudo prompt) is got past by opening Finder, then the raise is retried', async () => {
  const m = mac({ refuse: Infinity });
  assert.equal(await raiseToFront(22508, m), 'unstuck');
  assert.deepEqual(m.log, ['raise 22508', 'unstick', 'raise 22508']);
  assert.equal(await m.front(), 22508);
});

test('a Chrome that still cannot be raised refuses the step rather than leave the keys going to another app', async () => {
  const m = mac({ refuse: Infinity, unstickWorks: false });
  await assert.rejects(raiseToFront(22508, m), /could not bring his Chrome \(pid 22508\) to the front: pid 100 keeps it/);
});

test('a window on another Space is waited for, without a reopen when it shows in time', async () => {
  let n = 0, reopened = 0;
  const w = await chromeWindow(async () => (++n >= 2 ? { x: 0 } : null), { reopen: async () => { reopened++; }, sleep: async () => {} });
  assert.deepEqual(w, { x: 0 });
  assert.equal(reopened, 0);
});

test('a Chrome with no window on screen is reopened once, and its new window is used', async () => {
  let open = false, reopened = 0;
  const w = await chromeWindow(async () => (open ? { x: 1 } : null), { reopen: async () => { reopened++; open = true; }, sleep: async () => {} });
  assert.deepEqual(w, { x: 1 });
  assert.equal(reopened, 1);
});

test('a Chrome that shows no window even after the reopen falls back to the main display', async () => {
  let reopened = 0, finds = 0;
  const w = await chromeWindow(async () => { finds++; return null; }, { reopen: async () => { reopened++; }, sleep: async () => {} });
  assert.equal(w, null);
  assert.equal(reopened, 1);
  assert.equal(finds, 7);
});

test('the front app is named from what lsappinfo answers', () => {
  assert.equal(appNameIn('"Messages" ASN:0x0-0x3b03b: (in front) \n    bundleID=[ NULL ] \n'), 'Messages');
  assert.equal(appNameIn('"Google Chrome" ASN:0x0-0x1: '), 'Google Chrome');
  assert.equal(appNameIn(''), null);
});

test('an app already in front with a window is not raised again; any other is', async () => {
  const win = { x: 0, y: 0, w: 10, h: 10 };
  const up = (front, window) => alreadyUp('Messages', { front: async () => front, window: async () => window });
  assert.equal(await up('Messages', win), win);
  assert.equal(await up('Messages', null), null, 'in front with every window closed: reopened');
  assert.equal(await up('Finder', win), null, 'behind another app');
  assert.equal(await up(null, win), null, 'the front app could not be read');
});

const windows = (active) => [{ id: 'a', active, tabs: [{ id: '1', title: 'Cart', url: 'https://www.walmart.com/cart' }, { id: '2', title: 'x', url: 'https://x.example/' }] }];
test('the page address is asked of his own Chrome by pid, and is the front window\'s active tab', async () => {
  const asked = [];
  const script = async (args) => { asked.push(args); return JSON.stringify(windows('1')); };
  assert.equal(await chromeAddress({ pid: async () => 22508, script }), 'https://www.walmart.com/cart');
  assert.deepEqual(asked, [['22508']]);
  await assert.rejects(chromeAddress({ pid: async () => 22508, script: async () => '[]' }), /no window/);
});

test('a tab put in front that did not come is an error', async () => {
  const asked = [];
  const d = (active) => ({ pid: async () => 22508, script: async (args) => { asked.push(args); return JSON.stringify(windows(active)); } });
  await chromeWins(['a', '2'], d('2'));
  assert.deepEqual(asked, [['22508', 'a', '2']]);
  await assert.rejects(chromeWins(['a', '2'], d('1')), /did not bring the tab forward/);
});

test('with his Chrome not running the address is an error, and no script starts one', async () => {
  const script = async () => assert.fail('a script ran');
  await assert.rejects(chromeAddress({ pid: async () => null, script }), /not running/);
});

/** A Chrome macOS fails to reach `misses` times before it answers. */
function flaky(misses, message = `${NOT_REACHED} 22508: ScriptingBridge says it is not running, AppKit lists it`) {
  const asked = [], waits = [];
  return { asked, waits, pid: async () => 22508, sleep: async (ms) => { waits.push(ms); },
    script: async (args) => { asked.push(args); if (asked.length <= misses) throw new Error(message); return JSON.stringify(windows('2')); } };
}

test('a running Chrome macOS did not reach is asked again, for a read and for putting a tab in front', async () => {
  const read = flaky(1);
  assert.equal(await chromeAddress(read), 'https://x.example/');
  assert.equal(read.asked.length, 2);
  const show = flaky(2);
  assert.equal((await chromeWins(['a', '2'], show))[0].active, '2');
  assert.deepEqual(show.asked, Array(3).fill(['22508', 'a', '2']));
  assert.equal(show.waits.length, 2);
});

test('a Chrome never reached is an error saying what macOS answered and how often it was asked', async () => {
  const d = flaky(Infinity);
  await assert.rejects(chromeWins([], d), /did not reach Chrome pid 22508: .*AppKit lists it \(3 tries\)/);
  assert.equal(d.asked.length, 3);
});

test('any other script failure is not repeated', async () => {
  const d = flaky(Infinity, 'the tab closed as it was being put in front');
  await assert.rejects(chromeWins(['a', '2'], d), /the tab closed/);
  assert.equal(d.asked.length, 1);
});

test('a failed script is reported by its reason, not its source', () => {
  const e = (o) => Object.assign(new Error('Command failed: /usr/bin/osascript -e function run(argv) {'), o);
  assert.equal(scriptFailure(e({ code: 1, stderr: `execution error: Error: Error: ${NOT_REACHED} 7: x (-2700)\n` }), 15), `${NOT_REACHED} 7: x (-2700)`);
  assert.equal(scriptFailure(e({ code: 1, stderr: 'a warning\n36:49: execution error: Google Chrome got an error: AppleEvent timed out. (-1712)\n' }), 15),
    'Google Chrome got an error: AppleEvent timed out. (-1712)');
  assert.equal(scriptFailure(e({ killed: true, stderr: '' }), 15), 'osascript gave no answer in 15 s');
  assert.equal(scriptFailure(e({ code: 2, stderr: '' }), 15), 'osascript exited 2 and said nothing');
});
