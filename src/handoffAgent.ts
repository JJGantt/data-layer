/**
 * The handoff agent: carries out Jared's taps on the screen a session handed him (handoff.ts).
 *
 * One runs on each machine that owns a screen, and answers only the targets that machine has
 * (HANDOFF_TARGETS): the Mac `mac-screen` and `mac-chrome`, the Pi `pi-browser`. A screen exists on one
 * machine only, so unlike every other agent here there is no fallback: a handoff for a machine that is
 * down stays unclaimed, and the missed-row sweep reports it.
 *
 * For each new handoff it screenshots the target and stores it (shared-images), which is what the hub
 * pushes to the phone. For each action he sends it clicks or types on the real screen, clears any typed
 * text from the row, and screenshots again.
 *
 * On the Mac it is its own process (handoffMain.ts) under hands-launch (hands/), which holds Screen
 * Recording and Accessibility. On the Pi it runs inside data-http (http.ts), which needs no grant.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { getClient } from './client.js';
import { onInserts } from './realtime.js';
import { uuid } from './helpers.js';
import { BUCKET, putFailure } from './images.js';
import { cropPng, diffAround } from './pngDiff.js';
import { activityMessage, agentWorker, failureIsError, MAC_LOCKED, screenLocked, AGENT_BEAT_MS, ASK_EXPIRE_MS, ASK_EXPIRED_ERROR, askExpired, bannerText, beatFailureLevel, endedMessage, HisInput, inUseRefusal, NO_SUCH_TAB, updateLive } from './handoff.js';
import { followUp } from './desk.js';
import { inOrder, Shots } from './handoffShots.js';
import { judgeShot, pauseVerdict, type Look } from './handoffOutcome.js';
import { CHROME_SCRIPT, chromeShowing, NOT_REACHED, onShow, scriptFailure, tabToShow, type ChromeWin, type Showing } from './handoffFront.js';
import { signedRow } from './desksign.js';
import { appEnv } from './appEnv.js';

const execFileP = promisify(execFile);
/** Every command here gets the bare environment: `osascript` and `open` pass theirs to an app they start (appEnv.ts). */
const run = (file: string, args: string[], opts: { timeout?: number; maxBuffer?: number } = {}) => execFileP(file, args, { ...opts, env: appEnv() });

const HANDS = process.env.HANDS_BIN || path.join(process.cwd(), 'hands/bin/hands');
const CDP = process.env.HANDOFF_CDP || 'http://127.0.0.1:9223';
/**
 * A click starts something the screen shows a moment later (a page loading, a menu opening), and no
 * event says "the screen has finished changing". So the screenshot after an action waits this long;
 * a result still in motion is what the Refresh button is for.
 */
const SETTLE_MS = Number(process.env.HANDOFF_SETTLE_MS || 1200);

/** A screenshot of the whole screen (Mac: the display; browser: the viewport), the rectangle of the real
 *  screen it shows (points / CSS pixels), which is where a tap at a fraction of it lands, and `focus`:
 *  the part that matters (a region or an element), as fractions of it, or null. */
type Frame = { png: Buffer; width: number; height: number; rect: Rect; focus: Rect | null };
type Rect = { x: number; y: number; w: number; h: number };
/** What a handoff asked to be shown: `app` (mac-screen), `region` (fractions of the screen or page),
 *  `selector` (pi-browser), and Jared's `whole` toggle. */
type Ask = { id: string; target: string; app: string | null; region: Rect | null; selector: string | null; whole: boolean;
  session?: string | null; driver?: string | null; tab?: string | null; showing?: Showing | null; taps?: number; typed?: number };
interface Screen {
  /** Puts the ask's app in front even with a system dialog up, which stays above it. Only for his opening the ask. */
  raise?(h: Ask): Promise<void>;
  shot(h: Ask): Promise<Frame>;
  /** A click at a fraction of `rect`: `button` left or right, `clicks` 1 or 2, `modifiers` held. */
  tap(h: Ask, rect: Rect, fx: number, fy: number, how?: Click): Promise<void>;
  hover(h: Ask, rect: Rect, fx: number, fy: number): Promise<void>;
  /** The wheel at a fraction of `rect`, `amount` screens (of `rect`) in `direction`. */
  scroll(h: Ask, rect: Rect, fx: number, fy: number, direction: string, amount: number): Promise<void>;
  drag(h: Ask, rect: Rect, fx: number, fy: number, fx2: number, fy2: number): Promise<void>;
  type(h: Ask, text: string): Promise<void>;
  /** A key as handoff.normalizeKey writes it: modifiers then the key, joined by '+' ('cmd+shift+z'). */
  key(h: Ask, combo: string): Promise<void>;
}
type Click = { button?: 'left' | 'right'; clicks?: number; modifiers?: string[] };

/** A region the session gave, as fractions, clamped to the window or page; null when there is none. */
function regionOf(h: Ask): Rect | null {
  const r = h.region;
  if (h.whole || !r || ![r.x, r.y, r.w, r.h].every(Number.isFinite)) return null;
  const x = Math.min(Math.max(r.x, 0), 1), y = Math.min(Math.max(r.y, 0), 1);
  const w = Math.min(Math.max(r.w, 0.02), 1 - x), h2 = Math.min(Math.max(r.h, 0.02), 1 - y);
  return { x, y, w, h: h2 };
}

// ---- the Mac ---------------------------------------------------------------------------------------

export async function hands(args: string[], input?: string, timeout = 15_000): Promise<string> {
  const p = run(HANDS, args, { timeout });
  if (input != null) { p.child.stdin?.end(input); }
  try {
    const { stdout } = await p;
    return stdout;
  } catch (e: any) {
    // Killed by the timeout, execFile says only "Command failed" with no stderr; say which it was.
    if (e?.killed) throw new Error(`hands ${args.join(' ')} timed out after ${timeout / 1000} s and was killed`);
    throw e;
  }
}

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** The screen inside `rect` (points, global coordinates), captured as it shows there. Capturing the
 *  rectangle rather than a window id is what keeps the picture and the tap mapping the same area: a
 *  window captured by id can come back larger than the bounds the window list gives it (full-screen
 *  Chrome's page window captures with its tab strip and toolbar above it), so a tap placed by fraction
 *  of those bounds would land offset from what he tapped on. */
async function captureRect(rect: Rect): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), 'handoff-'));
  const file = path.join(dir, 'shot.png');
  try {
    const r = [rect.x, rect.y, rect.w, rect.h].map((v) => Math.round(v)).join(',');
    try {
      await run('/usr/sbin/screencapture', ['-x', '-t', 'png', `-R${r}`, file], { timeout: 15_000 });
    } catch (e) {
      const { stdout } = await run('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], { timeout: 5_000 }).catch(() => ({ stdout: '' }));
      if (screenLocked(stdout)) throw new Error(MAC_LOCKED);
      throw e;
    }
    return await readFile(file);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// EACH SCREENSHOT AND TAP takes his Chrome AS IT STANDS, never a tab chosen for it. A page
// he works through opens windows of its own (a card form, a 3-D Secure check) in front of the one he was
// on; selecting a tab before each screenshot or tap would put the old window back over the new one, so he
// would see the unchanged page and each tap would open another copy behind it. A tab is selected at two
// moments only: when the ask goes up (the `tab` it named) and when he opens it (`showAsk`).

// TWO CHROMES CAN BE RUNNING: his own, which the Claude extension drives, and an on-demand one started with
// its own --user-data-dir (the YouTube sign-in browser, data-layer youtubeAccount.ts). AppleScript's
// "Google Chrome" then resolves to either, and `activate` raised the YouTube one: he signed in to Google
// there while the session's Tuya tab waited in the other. So his Chrome is found by PID — the main
// `Google Chrome` process started without --user-data-dir — and raised by that pid (`hands activate`).
async function mainChromePid(): Promise<number | null> {
  const { stdout } = await run('/usr/bin/pgrep', ['-x', 'Google Chrome']).catch(() => ({ stdout: '' }));
  for (const pid of stdout.split('\n').map((l) => Number(l.trim())).filter((n) => n > 0)) {
    const { stdout: args } = await run('/bin/ps', ['-o', 'args=', '-p', String(pid)]).catch(() => ({ stdout: '' }));
    if (args && !/--user-data-dir/.test(args)) return pid;
  }
  return null;
}

type ChromeDeps = { pid(): Promise<number | null>; script(args: string[]): Promise<string>; sleep?(ms: number): Promise<void> };
const askChrome: ChromeDeps = {
  pid: mainChromePid,
  script: async (args: string[]) => {
    try { return (await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CHROME_SCRIPT, ...args], { timeout: 15_000, maxBuffer: 8 << 20 })).stdout; }
    catch (e) { throw new Error(scriptFailure(e, 15)); }
  },
};
const CHROME_WAITS = [300, 1000];

/** His own Chrome's windows, front first, asked of that process by pid. Given a window and tab, that tab is put in
 *  front of them first, and it is an error when it did not come. macOS now and then does not reach a Chrome that is
 *  running and answered a second before, so that one failure is tried again (each retry counted), the pid read afresh. */
export async function chromeWins(show: [win: string, tab: string] | [] = [], d: ChromeDeps = askChrome): Promise<ChromeWin[]> {
  let out: string | undefined;
  for (let attempt = 0; out === undefined; attempt++) {
    const pid = await d.pid();
    if (!pid) throw new Error('his Chrome is not running');
    try { out = await d.script([String(pid), ...show]); }
    catch (e: any) {
      if (!String(e.message).includes(NOT_REACHED)) throw e;
      if (attempt >= CHROME_WAITS.length) throw new Error(`${e.message} (${attempt + 1} tries)`);
      console.warn(`[handoff] ${e.message}; trying again`);
      await (d.sleep || macRaise.sleep)(CHROME_WAITS[attempt]);
    }
  }
  const wins = JSON.parse(out) as ChromeWin[];
  if (show.length && wins[0]?.active !== show[1]) throw new Error('Chrome did not bring the tab forward');
  return wins;
}

/** The address of the page in front in his Chrome. */
export async function chromeAddress(d: ChromeDeps = askChrome): Promise<string | null> {
  const front = (await chromeWins([], d))[0];
  if (!front) throw new Error('his Chrome has no window');
  return front.tabs.find((t) => t.id === front.active)?.url || null;
}

/** What is in front on the Mac now, for an ask to record. */
async function showingNow(target: string): Promise<Showing> {
  const app = await frontName();
  return target === 'mac-chrome' ? chromeShowing(app, await chromeWins()) : { app };
}

/** The pid of the app in front, as LaunchServices has it. */
async function frontPid(): Promise<number | null> {
  // `info front` in one call answers nothing when its output is not a terminal; the app's ASN is asked first.
  const asn = (await run('/usr/bin/lsappinfo', ['front']).catch(() => ({ stdout: '' }))).stdout.trim();
  if (!asn) return null;
  const { stdout } = await run('/usr/bin/lsappinfo', ['info', '-only', 'pid', asn]).catch(() => ({ stdout: '' }));
  const m = /\bpid"?\s*=\s*(\d+)/.exec(stdout);
  return m ? Number(m[1]) : null;
}

/** The name of the app in front, which for an ordinary app is the owner name `hands windows` lists. */
async function frontName(): Promise<string | null> {
  const asn = (await run('/usr/bin/lsappinfo', ['front']).catch(() => ({ stdout: '' }))).stdout.trim();
  if (!asn) return null;
  const { stdout } = await run('/usr/bin/lsappinfo', ['info', '-only', 'name', asn]).catch(() => ({ stdout: '' }));
  return appNameIn(stdout);
}
/** The app name in `lsappinfo info -only name`'s answer, which opens `"Messages" ASN:0x0-0x3b03b: `. */
export const appNameIn = (info: string): string | null => /^\s*"(.*?)" ASN:/.exec(info)?.[1] ?? null;

/** The app's window when the app is already in front with one on screen, so there is nothing to raise; null
 *  otherwise. An app with a menu or popover open answers no Apple Events until it closes, so asking it to
 *  `activate` before every step held each step 10 s for an app that was in front all along. */
export async function alreadyUp<W>(app: string, d: { front(): Promise<string | null>; window(): Promise<W | null> }): Promise<W | null> {
  return (await d.front()) === app ? d.window() : null;
}

/** After a raise that failed: a click or typing goes ahead only when the app is in front all the same. Anything else
 *  in front would take input meant for this app. A screenshot needs no such check: it shows what is there. */
export async function mustBeFront(app: string, why: string, front: () => Promise<string | null>): Promise<void> {
  const now = await front();
  if (now !== app) throw new Error(`could not bring ${app} to the front (${why}; ${now ?? 'an unknown app'} is there), so nothing was done`);
}

// AN APP AT A PASSWORD PROMPT KEEPS THE FRONT. While the app in front holds secure keyboard input (Terminal
// at a `sudo` Password: prompt turns it on by itself), macOS refuses every activation a background process
// asks for: `hands activate` (Accessibility's frontmost), NSRunningApplication.activate and AppleScript's
// `activate` all return success and change nothing, so the handoff showed that Terminal and his typing went
// into its prompt. A LaunchServices open (`open -b`, what a Dock click does) is still honoured, and once
// another app is in front the pid can be raised. So the raise is CHECKED; when it did not take, Finder
// (always running, never holding a field) is opened in between and the raise retried. If his Chrome is
// still not in front the action is refused: a step whose keys would go into another app's field must not
// go ahead.
export async function raiseToFront(pid: number, d: {
  raise(pid: number): Promise<void>; front(): Promise<number | null>; unstick(): Promise<void>; sleep(ms: number): Promise<void>;
}): Promise<'raised' | 'unstuck'> {
  const settled = async () => { for (let i = 0; i < 5; i++) { if (await d.front() === pid) return true; await d.sleep(200); } return false; };
  await d.raise(pid);
  if (await settled()) return 'raised';
  await d.unstick();
  await d.sleep(300);
  await d.raise(pid);
  if (await settled()) return 'unstuck';
  throw new Error(`could not bring his Chrome (pid ${pid}) to the front: pid ${await d.front() ?? '?'} keeps it`);
}
const macRaise = {
  raise: async (pid: number) => { await hands(['activate', String(pid)]); },
  front: frontPid,
  unstick: async () => { await run('/usr/bin/open', ['-b', 'com.apple.finder'], { timeout: 10_000 }); },
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

// HIS CHROME IN FRONT WITH NO WINDOW ON SCREEN (every window closed or minimized) has nothing to work on.
// `reopen`, what a Dock click sends, brings a minimized window back or opens a new one. AppleScript names
// Chrome by app, not pid, so it is sent only while his is the one Chrome running; with the YouTube one also
// up, his (verified in front) is given cmd+N instead. A window on another Space (a full-screen movie) shows
// once the Space switch finishes, so the reopen waits ~0.6 s for that first.
export async function chromeWindow<W>(find: () => Promise<W | null>, d: {
  reopen(): Promise<void>; sleep(ms: number): Promise<void>; tries?: number;
}): Promise<W | null> {
  const tries = d.tries ?? 7;
  for (let i = 0; i < tries; i++) {
    const w = await find();
    if (w) return w;
    if (i === 2) await d.reopen();
    if (i < tries - 1) await d.sleep(300);
  }
  return null;
}
async function reopenChrome(): Promise<void> {
  const { stdout } = await run('/usr/bin/pgrep', ['-x', 'Google Chrome']).catch(() => ({ stdout: '' }));
  if (stdout.trim().split('\n').filter(Boolean).length === 1) {
    await run('/usr/bin/osascript', ['-e', 'tell application "Google Chrome" to reopen'], { timeout: 10_000 });
  } else await hands(['key', 'cmd+n']);
  console.warn('[handoff] his Chrome had no window on screen; reopened one');
}


// `tell application … activate` STARTS an app that is not running. That is wanted the first time a handoff
// names it, and wrong afterwards: a tap closed it (Installer's Close button), and starting it again leaves a
// stray copy, often with no window. So an app that has quit during its handoff is left quit and the main
// display is shown. `running` null (could not tell) raises it as usual.
export function appRaiser(running: (app: string) => Promise<boolean | null>, keep = 50) {
  const raised = new Set<string>();   // handoffs whose app has been raised once, oldest first; bounded
  return async (id: string, app: string): Promise<'raise' | 'quit'> => {
    const key = `${id} ${app}`;
    if (raised.has(key)) return (await running(app)) === false ? 'quit' : 'raise';
    raised.add(key);
    if (raised.size > keep) raised.delete(raised.values().next().value!);
    return 'raise';
  };
}
/** `is running` never starts the app it asks about. */
async function appRunning(app: string): Promise<boolean | null> {
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', `application ${JSON.stringify(app)} is running`], { timeout: 10_000 });
    return stdout.trim() === 'true' ? true : stdout.trim() === 'false' ? false : null;
  } catch (e: any) {
    console.warn(`[handoff] could not tell whether ${app} is running: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
    return null;
  }
}
const raiseOrQuit = appRaiser(appRunning);

/** The app brought to the front so what he taps on is its window, and the screen area its windows cover. The app is the owner name
 *  `hands windows` lists ('Google Chrome' for mac-chrome). */
function macWindow(fixedApp?: string): Screen {
  const front = async (h: Ask, acting = false): Promise<(Rect & { dialog?: boolean }) | null> => {
    // A SYSTEM DIALOG ON SCREEN WINS (an authentication sheet, or a privacy prompt like "node wants access
    // to control Music"), with or without an app named. It floats above every app, so it is what he sees and
    // taps on whatever the handoff named, and raising that app beneath it moves the keyboard focus to the
    // app: his tap on the dialog's field would land, and his typing then go into the window behind it.
    // So nothing is raised while one is up, and the screen it is on is the one shown. The one exception is him
    // opening the ask (`raise`): he has typed nothing yet, and a prompt unrelated to it would keep it behind.
    const dialog = (await hands(['dialog']).catch((e) => {
      console.warn(`[handoff] ${h.id}: could not look for a system dialog, so the app is shown: ${e.message}`);
      return '';
    })).trim();
    if (dialog) return { ...JSON.parse(dialog), dialog: true } as Rect & { dialog?: boolean };
    return raiseApp(h, acting);
  };
  const raiseApp = async (h: Ask, acting = false): Promise<Rect | null> => {
    const app = fixedApp || h.app;
    if (!app) throw new Error('mac-screen needs the app whose window to show (no system dialog is on screen)');
    if (h.target === 'mac-chrome') {
      const pid = await mainChromePid();
      if (!pid) throw new Error('his Chrome is not running');
      if (await raiseToFront(pid, macRaise) === 'unstuck') console.warn(`[handoff] ${h.id}: another app held the front against his Chrome; raised it after opening Finder`);
      const win = await chromeWindow(async () => { try { return JSON.parse(await hands(['window', app])) as Rect; } catch { return null; } },
        { reopen: reopenChrome, sleep: macRaise.sleep });
      if (!win) console.warn(`[handoff] ${h.id}: ${app} has no window on screen; showing the main display`);
      return win;
    }
    if (await raiseOrQuit(h.id, app) === 'quit') {
      console.log(`[handoff] ${h.id}: ${app} has quit since it was shown; left quit, showing the main display`);
      return null;
    }
    const up = await alreadyUp(app, { front: frontName,
      window: async () => { try { return JSON.parse(await hands(['window', app])) as Rect; } catch { return null; } } });
    if (up) return up;
    try {
      // `reopen` is what a click on the Dock icon sends: an app running with every window closed (Messages,
      // which stays running after its window is closed) opens its main window, and one that already has a
      // window is left as it is. `activate` alone brings a windowless app forward with nothing to show.
      await run('/usr/bin/osascript', ['-e', `tell application ${JSON.stringify(app)}`, '-e', 'reopen', '-e', 'activate', '-e', 'end tell'], { timeout: 10_000 });
    } catch (e: any) {
      // A system dialog's owner (a SecurityAgent prompt) is not an app that takes `activate`; it is
      // already in front, so the capture and the click go ahead. A timeout (the app too busy to answer
      // Apple Events) is killed with no stderr, so it is named rather than left as a bare 'Command failed'.
      const why = e.killed ? 'no answer in 10 s' : (String(e.stderr || '').trim() || String(e.message).split('\n')[0]);
      console.warn(`[handoff] could not bring ${app} to the front: ${why}`);
      if (acting) await mustBeFront(app, why, frontName);
    }
    // An app on another Space has no window on screen until the switch to it finishes, so the window is
    // looked for again for a few seconds. An app with none at all (Keychain Access between its password
    // prompts, whose dialog another process draws) is null: the handoff then shows the main display as it
    // stands rather than failing, since what he is asked about is on screen, just not in that app's window.
    for (let i = 0; ; i++) {
      try { return JSON.parse(await hands(['window', app])) as Rect; }
      catch (e: any) {
        if (i >= 6) { console.warn(`[handoff] ${h.id}: ${app} has no window on screen; showing the main display`); return null; }
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  };
  return {
    async raise(h) { if (fixedApp || h.app) await raiseApp(h); },
    async shot(h) {
      // The whole display the app is on, or the part of it the session asked for. The app is only
      // brought to the front; what he sees and taps on is the screen itself.
      const win = await front(h);
      const at = win ? [win.x + win.w / 2, win.y + win.h / 2] : [1, 1];   // no window: the main display
      const scr = JSON.parse(await hands(['screen', String(at[0]), String(at[1])])) as Rect;
      const png = await captureRect(scr);
      // Framed on the dialog when one is up: it is what he has to answer, wherever the session's region was.
      const d = win && (win as any).dialog ? win : null;
      const focus = d ? { x: Math.max(0, (d.x - scr.x) / scr.w - 0.03), y: Math.max(0, (d.y - scr.y) / scr.h - 0.03),
        w: Math.min(1, d.w / scr.w + 0.06), h: Math.min(1, d.h / scr.h + 0.06) } : regionOf(h);
      return { png, ...pngSize(png), rect: scr, focus };
    },
    async tap(h, rect, fx, fy, how = {}) {
      // Another app may have come to the front since the screenshot (he went to the Mac): the click is
      // meant for this app, so it is brought back first.
      await front(h, true);
      await hands(['click', String(rect.x + fx * rect.w), String(rect.y + fy * rect.h), how.button || 'left',
        String(how.clicks || 1), (how.modifiers || []).join('+')].filter(Boolean));
    },
    async hover(h, rect, fx, fy) { await front(h, true); await hands(['move', String(rect.x + fx * rect.w), String(rect.y + fy * rect.h)]); },
    async scroll(h, rect, fx, fy, direction, amount) {
      await front(h, true);
      const [dx, dy] = scrollDelta(rect, direction, amount);
      await hands(['scroll', String(rect.x + fx * rect.w), String(rect.y + fy * rect.h), String(dx), String(dy)]);
    },
    async drag(h, rect, fx, fy, fx2, fy2) {
      await front(h, true);
      await hands(['drag', String(rect.x + fx * rect.w), String(rect.y + fy * rect.h), String(rect.x + fx2 * rect.w), String(rect.y + fy2 * rect.h)]);
    },
    async type(h, text) { await front(h, true); await hands(['type'], text); },
    async key(h, combo) { await front(h, true); await hands(['key', combo]); },
  };
}


// ---- the Pi's automation browser, over the DevTools protocol ---------------------------------------

/** The page the browser is showing: the first page target, which is the most recently active tab. */
async function cdpPage(): Promise<WebSocket> {
  const r = await fetch(`${CDP}/json`, { signal: AbortSignal.timeout(10_000) });
  const pages = ((await r.json()) as any[]).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) throw new Error(`no page open in the browser at ${CDP}`);
  const ws = new WebSocket(pages[0].webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise<void>((ok, bad) => { ws.once('open', () => ok()); ws.once('error', bad); });
  return ws;
}

async function cdp<T = any>(method: string, params: Record<string, unknown> = {}, waitMs = 20_000): Promise<T> {
  const ws = await cdpPage();
  try {
    const id = 1;
    ws.send(JSON.stringify({ id, method, params }));
    return await new Promise<T>((ok, bad) => {
      const t = setTimeout(() => bad(new Error(`${method} got no answer`)), waitMs);
      ws.on('message', (m) => {
        const msg = JSON.parse(String(m));
        if (msg.id !== id) return;
        clearTimeout(t);
        if (msg.error) bad(new Error(`${method}: ${msg.error.message}`)); else ok(msg.result);
      });
    });
  } finally { ws.close(); }
}

/** How far a scroll moves, in the units of `rect` (points on the Mac, CSS pixels in the browser), as
 *  [dx, dy] with positive meaning right and down: the direction the view travels over the content. */
export function scrollDelta(rect: Rect, direction: string, amount: number): [number, number] {
  const v = Math.round(rect.h * amount), w = Math.round(rect.w * amount);
  switch (direction) {
    case 'up': return [0, -v];
    case 'down': return [0, v];
    case 'left': return [-w, 0];
    case 'right': return [w, 0];
    default: throw new Error(`unknown scroll direction ${direction}`);
  }
}

const NAMED: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }, tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 }, delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 }, space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 }, down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 }, right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 }, pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 }, end: { key: 'End', code: 'End', keyCode: 35 },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, { key: `F${i + 1}`, code: `F${i + 1}`, keyCode: 112 + i }])),
};
/** Punctuation: its DevTools `code` and Windows virtual key code (US layout). */
const PUNCT: Record<string, [string, number]> = { '`': ['Backquote', 192], '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219],
  ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188],
  '.': ['Period', 190], '/': ['Slash', 191] };
/** DevTools' modifier bits. */
const CDP_MOD: Record<string, number> = { option: 1, ctrl: 2, cmd: 4, shift: 8 };

/** One key combination (handoff.normalizeKey's form) as DevTools Input.dispatchKeyEvent fields: modifiers
 *  as its bitmask, and `text` only when the key types a character (no ctrl or cmd held). */
export function cdpKey(combo: string): { key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; text?: string } {
  const parts = combo.split('+');
  const name = parts.pop()!;
  const modifiers = parts.reduce((m, p) => m | (CDP_MOD[p] || 0), 0);
  const typing = !(modifiers & (CDP_MOD.ctrl | CDP_MOD.cmd));
  const named = NAMED[name];
  if (named) return { key: named.key, code: named.code, windowsVirtualKeyCode: named.keyCode, modifiers, ...(typing && named.text ? { text: named.text } : {}) };
  let code: string, vk: number;
  if (/^[a-z]$/.test(name)) { code = `Key${name.toUpperCase()}`; vk = name.toUpperCase().charCodeAt(0); }
  else if (/^[0-9]$/.test(name)) { code = `Digit${name}`; vk = name.charCodeAt(0); }
  else if (PUNCT[name]) [code, vk] = PUNCT[name];
  else throw new Error(`unknown key ${name}`);
  const key = modifiers & CDP_MOD.shift && /^[a-z]$/.test(name) ? name.toUpperCase() : name;
  return { key, code, windowsVirtualKeyCode: vk, modifiers, ...(typing ? { text: key } : {}) };
}

/** How long one screenshot of the Pi's browser may take before it is tried again (see piBrowser `shot`). */
const CAPTURE_MS = 10_000;

/** Margin around a selector's element, so the field's label and its button come with it. */
const ELEMENT_MARGIN = 24;

function piBrowser(): Screen {
  /** The viewport, and what matters in it as fractions of it: the selector's element (if it is on the
   *  page), else the region, else nothing. */
  async function framing(h: Ask): Promise<{ vw: number; vh: number; focus: Rect | null; scrollX: number; scrollY: number }> {
    const { result } = await cdp<any>('Runtime.evaluate', { returnByValue: true, expression: `(() => {
      const vw = innerWidth, vh = innerHeight, el = ${!h.whole && h.selector ? `document.querySelector(${JSON.stringify(h.selector)})` : 'null'};
      const b = el && el.getBoundingClientRect();
      return { vw, vh, sx: scrollX, sy: scrollY, b: b && b.width && b.height ? { x: b.x, y: b.y, w: b.width, h: b.height } : null };
    })()` });
    const v = result.value;
    let focus = regionOf(h);
    if (v.b) {
      const x = Math.max(0, v.b.x - ELEMENT_MARGIN), y = Math.max(0, v.b.y - ELEMENT_MARGIN);
      const w = Math.min(v.vw, v.b.x + v.b.w + ELEMENT_MARGIN) - x, hh = Math.min(v.vh, v.b.y + v.b.h + ELEMENT_MARGIN) - y;
      focus = w > 0 && hh > 0 ? { x: x / v.vw, y: y / v.vh, w: w / v.vw, h: hh / v.vh } : focus;
    }
    return { vw: v.vw, vh: v.vh, focus, scrollX: v.sx, scrollY: v.sy };
  }
  return {
    async shot(h) {
      // A capture sent while the page navigates (a sign-in submitting) can be dropped by Chromium and never
      // answered. A healthy one takes well under a second, so it is given CAPTURE_MS and tried once more,
      // framing again, since the page it frames may have changed; both fit inside handoff.ts STEP_MS.
      for (let attempt = 1; ; attempt++) {
        const f = await framing(h);
        try {
          // The clip is in page coordinates, the framing in the viewport's: offset by the scroll.
          const { data } = await cdp<{ data: string }>('Page.captureScreenshot', { format: 'png',
            clip: { x: f.scrollX, y: f.scrollY, width: f.vw, height: f.vh, scale: 1 } }, CAPTURE_MS);
          const png = Buffer.from(data, 'base64');
          return { png, ...pngSize(png), rect: { x: 0, y: 0, w: f.vw, h: f.vh }, focus: f.focus };
        } catch (e: any) {
          if (attempt > 1 || !/got no answer/.test(e.message)) throw e;
          console.warn(`[handoff] pi-browser capture got no answer in ${CAPTURE_MS / 1000}s; trying once more`);
        }
      }
    },
    async tap(_h, rect, fx, fy, how = {}) {
      const x = rect.x + fx * rect.w, y = rect.y + fy * rect.h;
      const button = how.button || 'left';
      const modifiers = (how.modifiers || []).reduce((m, p) => m | (CDP_MOD[p] || 0), 0);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      // A double click is two clicks, the second carrying clickCount 2, as a real one arrives.
      for (let n = 1; n <= (how.clicks || 1); n++) {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await cdp('Input.dispatchMouseEvent', { type, x, y, button, clickCount: n, modifiers });
        }
      }
    },
    async hover(_h, rect, fx, fy) { await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x + fx * rect.w, y: rect.y + fy * rect.h }); },
    async scroll(_h, rect, fx, fy, direction, amount) {
      const [deltaX, deltaY] = scrollDelta(rect, direction, amount);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: rect.x + fx * rect.w, y: rect.y + fy * rect.h, deltaX, deltaY });
    },
    async drag(_h, rect, fx, fy, fx2, fy2) {
      const x = rect.x + fx * rect.w, y = rect.y + fy * rect.h, x2 = rect.x + fx2 * rect.w, y2 = rect.y + fy2 * rect.h;
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      const STEPS = 10;
      for (let i = 1; i <= STEPS; i++) {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + (x2 - x) * i / STEPS, y: y + (y2 - y) * i / STEPS, button: 'left', buttons: 1 });
      }
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 });
    },
    async type(_h, text) { await cdp('Input.insertText', { text }); },
    async key(_h, combo) {
      const k = cdpKey(combo);
      // rawKeyDown for a shortcut, so the page sees the key without a character being inserted.
      await cdp('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...k });
      const { text: _t, ...up } = k;
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...up });
    },
  };
}

const SCREENS: Record<string, () => Screen> = {
  'mac-screen': () => macWindow(), 'mac-chrome': () => macWindow('Google Chrome'), 'pi-browser': piBrowser,
};
export const screens = new Map<string, Screen>();   // exported so a test can put a fake screen under a target
const screenFor = (target: string) => {
  if (!screens.has(target)) screens.set(target, SCREENS[target]());
  return screens.get(target)!;
};
/** Each handoff's recent screenshots of the whole screen, by `seq`, with the rectangle each shows, and the
 *  rectangle of `image` (the cropped picture the watch shows): what a tap made on it is measured in (the
 *  phone taps on the whole screen, the watch on `image`), and what the screen is checked against before
 *  anything is done there. */
const shown = new Shots<{ full: Rect; rect: Rect; png: Buffer }>();

// AN ASK TO JARED EXPIRES ASK_EXPIRE_MS after its last activity (handoff.ts `askExpired`), quietly: a step he left
// alone that long is one he did another way or is done with, and waking its session about it (to say it expired,
// or that it went back in the queue) makes a session re-read its whole conversation for nothing. One he is not
// touching never holds the screen from another session's ask either (`takeFront` puts it back in the queue,
// also without a word to its session).
// A SCREEN A SESSION DRIVES (drive_screen) does expire, silently, EXPIRE_MS after its last activity (when it
// opened, or the last action on it): a session that dies mid-drive leaves it open with nobody behind it. A
// screenshot is not activity: the agent takes one of every open handoff when it starts.
// A timer held for that moment: the clock is the event here.
const EXPIRE_MS = Number(process.env.HANDOFF_EXPIRE_MS || 30 * 60_000);
const expiries = new Map<string, NodeJS.Timeout>();
const drives = new Set<string>();   // open handoffs that are a session's own drive, the only ones that expire
function arm(handoff: string, last = Date.now()): void {
  if (!drives.has(handoff)) return;
  clearTimeout(expiries.get(handoff));
  expiries.set(handoff, setTimeout(() => expire(handoff).catch((e: any) => console.error(`[handoff] ${handoff}: expiring failed: ${e.message}`)),
    Math.max(0, last + EXPIRE_MS - Date.now())));
}
async function lastActivity(handoff: string, created: string, active?: string | null): Promise<number> {
  const { data } = await getClient().from('handoff_actions').select('created_at').eq('handoff', handoff)
    .order('created_at', { ascending: false }).limit(1);
  return Math.max(Date.parse(created), active ? Date.parse(active) : 0, data?.[0] ? Date.parse(data[0].created_at) : 0);
}
async function expire(handoff: string): Promise<void> {
  expiries.delete(handoff);
  const { data: r } = await getClient().from('handoffs').select('status,created_at,active_at').eq('id', handoff).single();
  if (!r || r.status !== 'open') return;
  const last = await lastActivity(handoff, r.created_at, r.active_at);
  const idle = Date.now() - last;
  if (idle < EXPIRE_MS) { arm(handoff, last); return; }   // acted on since the timer was set
  console.warn(`[handoff] ${handoff} expired: a drive untouched for ${Math.round(idle / 60_000)} min`);
  await getClient().from('handoffs').update({ status: 'cancelled', error: `expired: untouched for ${Math.round(EXPIRE_MS / 60_000)} min`,
    updated_at: new Date().toISOString() }).eq('id', handoff);
  await tellSession(handoff);
}

const askTimers = new Map<string, NodeJS.Timeout>();
function watchAsk(handoff: string, last = Date.now()): void {
  clearTimeout(askTimers.get(handoff));
  askTimers.set(handoff, setTimeout(() => expireAsk(handoff).catch((e: any) =>
    console.error(`[handoff] ${handoff}: expiring the ask failed: ${e.message}`)), Math.max(0, last + ASK_EXPIRE_MS - Date.now())).unref());
}
async function expireAsk(handoff: string): Promise<void> {
  askTimers.delete(handoff);
  const { data: r } = await getClient().from('handoffs').select('id,status,driver,session,note,created_at,active_at').eq('id', handoff).single();
  if (!r) return;
  const last = await lastActivity(handoff, r.created_at, r.active_at);
  if (!askExpired(r, last)) { if (!r.driver && ['open', 'queued'].includes(r.status)) watchAsk(handoff, last); return; }
  const { data: ended, error } = await getClient().from('handoffs')
    .update({ status: 'cancelled', error: ASK_EXPIRED_ERROR, updated_at: new Date().toISOString() })
    .eq('id', handoff).in('status', ['open', 'queued']).select('id');
  if (error) throw new Error(error.message);
  if (!ended?.length) return;   // it ended some other way in the meantime
  console.log(`[handoff] ${handoff} expired: untouched for ${Math.round((Date.now() - last) / 3_600_000)} h (${r.status}); `
    + `session ${r.session} not woken, note ${JSON.stringify(r.note)}`);
  await tellSession(handoff, true);   // quiet: clears its timers and opens the next queued ask
}

/**
 * A tap or typing is acted on only while the screen still looks like the screenshot he made it on. A
 * window moved or resized, another one in front, a page that scrolled or navigated: any of them puts
 * the tap somewhere he did not mean, so the action is dropped and he is sent the screen as it is now.
 * The tolerance lets a blinking caret or a small animation through and stops anything larger.
 */
const CHANGED = Number(process.env.HANDOFF_CHANGED_FRACTION || 0.05);
/** How much of the square around a tap made on the cropped picture (the watch) may have changed. He places a target
 *  there and presses a button later, long enough for a dialog far smaller than CHANGED to come up over the spot. */
const CHANGED_NEAR = 0.1;
const sameRect = (a: Rect, b: Rect) => ['x', 'y', 'w', 'h'].every((k) => Math.abs((a as any)[k] - (b as any)[k]) <= 2);

// ---- the work ---------------------------------------------------------------------------------------

const ASK = 'id,target,app,region,selector,whole,session,driver,requested,tab,showing';

// ONE AT A TIME ON ONE SCREEN. The Mac's display has one keyboard focus, so two sessions' asks open on it
// at once take each other's typing (one session's keychain dialog held the focus while another's sign-in
// was on his phone). An ask that arrives while another is open on the same screen is `queued`: no
// screenshot, no push. When the one in front ends, the oldest queued one opens (`promote`). Both Mac
// targets are one screen; a session's own drives (driver 'session') are not asks and never queue.
const screenOf = (target: string) => (target.startsWith('mac-') ? 'mac' : target);
const sameScreen = (target: string) => Object.keys(SCREENS).filter((t) => screenOf(t) === screenOf(target));
export const answering: string[] = [];   // filled by `start`

async function frontAsk(target: string, except?: string): Promise<string | null> {
  let q = getClient().from('handoffs').select('id').is('driver', null).eq('status', 'open').in('target', sameScreen(target));
  if (except) q = q.neq('id', except);
  const { data, error } = await q.limit(1);
  if (error) throw new Error(`could not read the open handoffs: ${error.message}`);
  return data?.[0]?.id || null;
}

/**
 * A session waits on one ask at a time (handoff.ts `supersede` does this when it asks; this is the same rule
 * kept by the agent, so a session whose tools predate it, and asks left open across a restart, obey it
 * too): every other ask of that session still waiting is ended, quietly, since it is the one asking again.
 */
async function retireOlder(session: string, keep: string, targets = answering,
  why = 'superseded: the session asked again'): Promise<void> {
  const { data, error } = await getClient().from('handoffs').select('id').eq('session', session).is('driver', null)
    .in('status', ['new', 'queued', 'open']).neq('id', keep).in('target', targets);
  if (error) throw new Error(`could not read session ${session}'s other handoffs: ${error.message}`);
  for (const h of data || []) {
    await getClient().from('handoffs').update({ status: 'cancelled', error: why, updated_at: new Date().toISOString() })
      .eq('id', h.id).in('status', ['new', 'queued', 'open']);
    console.log(`[handoff] ${h.id} ${why} (${keep})`);
    await tellSession(h.id, true);
  }
}

/**
 * Whether a new ask on that screen can open now. Only an ask he is WORKING on holds the line: one with no
 * activity for ACTIVE_MS (an action, share input, being opened) is put back in the queue and the new one
 * opens, because an ask nobody is touching held the screen and his newest one never reached him.
 */
const ACTIVE_MS = Number(process.env.HANDOFF_ACTIVE_MS || 2 * 60_000);
async function takeFront(target: string, id: string, always = false): Promise<boolean> {
  const cur = await frontAsk(target, id);
  if (!cur) return true;
  const { data: r } = await getClient().from('handoffs').select('created_at,active_at').eq('id', cur).single();
  if (!always && r && Date.now() - await lastActivity(cur, r.created_at, r.active_at) < ACTIVE_MS) return false;
  await getClient().from('handoffs').update({ status: 'queued', updated_at: new Date().toISOString() }).eq('id', cur).eq('status', 'open');
  clearTimeout(expiries.get(cur)); expiries.delete(cur);
  console.log(`[handoff] ${cur} ${always ? 'left for another he opened' : 'idle'}: back in the queue so ${id} can open (its session is not woken)`);
  return true;
}

/** Open the oldest queued ask on that screen when none is open there. */
async function promote(target: string): Promise<void> {
  if (await frontAsk(target)) return;
  const { data } = await getClient().from('handoffs').select(`${ASK},status`).eq('status', 'queued')
    .in('target', sameScreen(target).filter((t) => answering.includes(t))).order('created_at', { ascending: true }).limit(1);
  const h = data?.[0];
  if (!h) return;
  console.log(`[handoff] ${h.id} opens from the queue`);
  const active_at = new Date().toISOString();
  try {
    await publish(h, { status: 'open', active_at });
    arm(h.id);
  } catch (e: any) { await fail(h.id, `could not screenshot ${h.target}: ${e.message}`); }
}

async function publish(h: Ask, extra: Record<string, unknown> = {}): Promise<void> {
  const handoff = h.id;
  // The first screenshot of a Mac ask: the tab it named goes in front, and what is then in front is recorded.
  const first = h.target.startsWith('mac-') && !h.driver && !h.showing;
  if (first && h.target === 'mac-chrome' && h.tab) {
    const to = tabToShow({ app: null, tab: h.tab }, await chromeWins(), false);
    if (to === 'gone') throw new Error(`${NO_SUCH_TAB} ${h.tab}`);
    if (typeof to === 'object') await chromeWins([to.win, to.tab]);
  }
  const f = await screenFor(h.target).shot(h);
  let showing: Showing | null = null;
  if (first) {
    try { showing = await showingNow(h.target); }
    catch (e: any) { console.error(`[handoff] ${handoff}: could not read what is in front, so opening it later cannot restore its tab: ${e.message}`); }
  }
  // The phone gets the whole screen and frames the focus itself, so he can pinch out to the rest. The
  // watch has no room for that: `image` is the focus alone (or everything, after his Full toggle).
  const crop = f.focus && !h.whole ? cropPng(f.png, f.focus) : null;
  const fo = crop ? f.focus! : null;
  const held = { full: f.rect, png: f.png, rect: fo
    ? { x: f.rect.x + fo.x * f.rect.w, y: f.rect.y + fo.y * f.rect.h, w: fo.w * f.rect.w, h: fo.h * f.rect.h } : f.rect };
  // A dropped request on the Mac's network (`fetch failed`) is tried again twice, 1 s then 3 s later,
  // each retry counted; only a third failure fails the handoff.
  const store = async (png: Buffer) => {
    const name = `${uuid()}.png`;
    for (let attempt = 1; ; attempt++) {
      const began = Date.now();
      const { error: up } = await getClient().storage.from(BUCKET).upload(name, png, { contentType: 'image/png', upsert: true });
      if (!up) return name;
      const why = putFailure(up, Date.now() - began, png.length);
      if (attempt >= 3) throw new Error(`could not store the screenshot: ${why}`);
      console.warn(`[handoff] ${handoff}: storing the screenshot failed (${why}); trying again`);
      await new Promise((r) => setTimeout(r, attempt === 1 ? 1000 : 3000));
    }
  };
  // Where his typing will go (Mac): the focused field, in fractions of the whole screen, so the phone can
  // outline it and name it before he types. Read after the capture, from the same moment.
  let typing_into: Record<string, unknown> | null = null;
  if (h.target.startsWith('mac-')) {
    try {
      const out = (await hands(['focused'])).trim();
      if (out) {
        const z = JSON.parse(out);
        if (z.w > 0 && z.h > 0 && /Text|Combo|Search/.test(z.role)) typing_into = { label: z.label || null, secure: !!z.secure,
          x: (z.x - f.rect.x) / f.rect.w, y: (z.y - f.rect.y) / f.rect.h, w: z.w / f.rect.w, h: z.h / f.rect.h };
      }
    } catch (e: any) { console.error(`[handoff] ${handoff}: could not read where typing goes: ${e.message}`); }
  }
  const full = await store(f.png);
  const image = crop ? await store(crop) : full;
  const size = crop ? pngSize(crop) : { width: f.width, height: f.height };
  const { data: cur, error: seqErr } = await getClient().from('handoffs').select('seq').eq('id', handoff).single();
  if (seqErr) throw new Error(`could not read the handoff: ${seqErr.message}`);
  const seq = (cur?.seq || 0) + 1;
  shown.put(handoff, seq, held);   // before the row says so: an action on it can arrive the moment it does
  const live = await updateLive(handoff, { image, ...size, full_image: full, focus: f.focus, typing_into, ...(showing ? { showing } : {}), seq, ...extra })
    .catch((e) => { throw new Error(`could not record the screenshot: ${e.message}`); });
  if (!live) {
    console.log(`[handoff] ${handoff} ended while its screenshot was being taken; left ended`);
    // Whoever ended it did not come through here: its banner, its window and the next ask in line are seen to now.
    await tellSession(handoff, true);
    return;
  }
  if (!expiries.has(handoff)) arm(handoff);
}

// The banner process (hands/bin/banner) up on the Mac's screen for each drive, killed when the drive ends however it
// ends. It exits by itself if this agent does, so a crash never leaves one up. A banner that cannot start is reported;
// it does not stop the drive, whose push to his phone still tells him.
const BANNER = path.join(path.dirname(HANDS), 'banner');
const banners = new Map<string, ChildProcess>();

function showBanner(handoff: string, note: string): void {
  hideBanner(handoff);
  const p = spawn(BANNER, [bannerText(note)], { stdio: 'ignore' });
  p.on('error', (e) => console.error(`[handoff] ${handoff}: could not put the driving banner up: ${e.message}`));
  p.on('exit', (code, sig) => {
    if (banners.get(handoff) !== p) return;
    banners.delete(handoff);
    if (sig !== 'SIGTERM') console.error(`[handoff] ${handoff}: the driving banner exited during the drive (${sig || code})`);
  });
  banners.set(handoff, p);
}

function hideBanner(handoff: string): void {
  const p = banners.get(handoff);
  banners.delete(handoff);
  if (p && p.exitCode == null) p.kill('SIGTERM');
}

/** End a drive refused at open: failed with the reason, which the opening session reads as its error. Not reported
 *  as an error: the refusal is the guard working. */
async function refuse(handoff: string, why: string): Promise<void> {
  await updateLive(handoff, { status: 'failed', error: why.slice(0, 300) })
    .catch((e) => console.error(`[handoff] ${handoff}: refusal not recorded: ${e.message}`));
  drives.delete(handoff);
}

async function fail(handoff: string, why: string): Promise<void> {
  (failureIsError(why) ? console.error : console.warn)(`[handoff] ${handoff} failed: ${why}`);
  try {
    if (!(await updateLive(handoff, { status: 'failed', error: why.slice(0, 300) }))) return;   // it had already ended, and was told so
  } catch (e: any) { console.error(`[handoff] ${handoff}: its failure was not recorded: ${e.message}`); }
  await tellSession(handoff);
}

// The Terminal window a drive_screen session opened, by handoff: its tty, so the window can be closed
// when the drive ends however it ends (closed, failed, expired). This agent has no Automation grant for
// Terminal, so the Mac orchestrator closes it (`close_window`), and only while it holds nothing but an
// idle shell: a command the session left running there keeps the window open.
const terminalWindows = new Map<string, string>();

/** The ttys every Terminal login shell is on now. */
async function loginTtys(): Promise<Set<string>> {
  const { stdout } = await run('/bin/ps', ['-Ao', 'tty=,comm='], { timeout: 5_000 });
  return new Set(stdout.split('\n').map((l) => l.trim().split(/\s+/))
    .filter(([tty, comm]) => tty && tty !== '??' && comm === 'login').map(([tty]) => `/dev/${tty}`));
}

async function closeTerminalOf(handoff: string): Promise<void> {
  const tty = terminalWindows.get(handoff);
  if (!tty) return;
  terminalWindows.delete(handoff);
  const { error } = await getClient().from('desk_commands')
    .insert(signedRow({ id: uuid(), kind: 'close_window', payload: { tty, target: 'mac' } }));
  if (error) console.error(`[handoff] ${handoff} ended but its Terminal window on ${tty} was not asked to close: ${error.message}`);
}

/** End a session's own drives on the screen it has just asked him about, quietly (it knows). */
async function endDrives(session: string, ask: string, target: string): Promise<void> {
  const { data, error } = await getClient().from('handoffs').select('id').eq('session', session).eq('driver', 'session')
    .in('status', ['new', 'open']).in('target', sameScreen(target).filter((t) => answering.includes(t)));
  if (error) throw new Error(`could not read session ${session}'s drives: ${error.message}`);
  for (const h of data || []) {
    await getClient().from('handoffs').update({ status: 'done', error: `handed to Jared as ${ask}`, updated_at: new Date().toISOString() })
      .eq('id', h.id).in('status', ['new', 'open']);
    console.log(`[handoff] drive ${h.id} ended: its session asked Jared for that screen (${ask})`);
    await tellSession(h.id, true);
  }
}

// THE SESSION IS WOKEN BY THE OUTCOME, NOT BY HIS INPUT. A step he finishes on the screen (a code typed, a
// sign-in, a card entered) usually shows no end the session could wait on from a shell, and he should never
// have to press Done or say so himself. So once his input on an ask goes quiet for QUIET_MS, this agent
// checks the outcome the ask named (`done_when` / `done_url`, handoffOutcome.ts) and tells the session
// (activityMessage) only when it shows, or when it cannot be checked. A pause before the outcome shows
// wakes nobody: a session woken at every pause re-reads its whole context each time. One check per burst
// of input, never a timer of its own: no input, no check.
const QUIET_MS = 5_000;
const nudges = new Map<string, ReturnType<typeof setTimeout>>();
function nudge(handoff: string): void {
  clearTimeout(nudges.get(handoff));
  nudges.set(handoff, setTimeout(() => {
    nudges.delete(handoff);
    (async () => {
      const { data: r, error } = await getClient().from('handoffs')
        .select(`${ASK},status,taps,typed,note,done_when,done_url`).eq('id', handoff).single();
      if (error || !r) throw new Error(error?.message || 'row gone');
      if (r.status !== 'open' || !r.session || r.driver === 'session') return;
      const v = await pauseVerdict(r, lookAt(r));
      if (v.urlError) console.warn(`[handoff] ${handoff}: the page address could not be read (${v.urlError}); the screenshot decided`);
      if (v.how === 'url unread' || v.how === 'judge failed') {
        console.error(`[handoff] ${handoff}: his input paused and its outcome could not be checked (${v.how}: ${v.why}); waking the session to look`);
      }
      if (!v.wake) { console.log(`[handoff] ${handoff}: his input paused; outcome not shown yet (${v.how}: ${v.why})`); return; }
      const { data: still } = await getClient().from('handoffs').select('status').eq('id', handoff).single();
      if (still?.status !== 'open') return;   // it ended during the check: its end message is the one he needs
      const sent = await followUp(activityMessage(r, v), r.session);
      if (!sent.ok) throw new Error(sent.error);
    })().catch((e: any) => console.error(`[handoff] ${handoff}: his input went quiet but the session was not told to look: ${e.message || e}`));
  }, QUIET_MS));
}

/** What the outcome check looks at for one ask. On the Mac it captures the screen as it stands, raising no
 *  app: he is working it live. */
function lookAt(h: Ask): Look {
  return {
    async url() {
      if (h.target === 'pi-browser') {
        const { result } = await cdp<any>('Runtime.evaluate', { returnByValue: true, expression: 'location.href' });
        return String(result?.value || '') || null;
      }
      return h.target === 'mac-chrome' ? chromeAddress() : null;
    },
    async shot() {
      if (h.target.startsWith('mac-')) {
        const full = shown.at(h.id)?.full || JSON.parse(await hands(['screen', '1', '1'])) as Rect;
        return captureRect(full);
      }
      return (await screenFor(h.target).shot(h)).png;
    },
    judge: judgeShot,
  };
}

/** The session that asked is not waiting on the handoff (handoff.ts): this message is what wakes it. Every
 *  end passes through here, so it is also where the next queued ask on that screen opens. An end the
 *  session made itself (`bySession`: it asked again, or closed it on seeing the step done) is not sent
 *  back to it. */
async function tellSession(handoff: string, bySession = false): Promise<void> {
  try { await told(handoff, bySession); }
  finally {
    const { data } = await getClient().from('handoffs').select('target').eq('id', handoff).maybeSingle();
    if (data) await promote(data.target).catch((e: any) => console.error(`[handoff] opening the next queued handoff after ${handoff} failed: ${e.message}`));
  }
}
async function told(handoff: string, bySession: boolean): Promise<void> {
  await closeTerminalOf(handoff);
  hideBanner(handoff);
  shown.drop(handoff);
  clearTimeout(expiries.get(handoff)); expiries.delete(handoff); drives.delete(handoff);
  clearTimeout(nudges.get(handoff)); nudges.delete(handoff);
  clearTimeout(askTimers.get(handoff)); askTimers.delete(handoff);
  const { data: r, error } = await getClient().from('handoffs')
    .select('id,status,taps,typed,error,seq,note,session,driver').eq('id', handoff).single();
  if (error || !r) { console.error(`[handoff] ${handoff} ended but could not be read to tell its session: ${error?.message}`); return; }
  if (!r.session) return;   // a caller with no session waited on the row itself
  if (r.driver === 'session' || bySession) return;   // the session ended it itself and already knows
  const sent = await followUp(endedMessage(r), r.session).catch((e: any) => ({ ok: false as const, error: String(e.message || e) }));
  if (!sent.ok) console.error(`[handoff] ${handoff} ended (${r.status}) but session ${r.session} was not told: ${sent.error}`);
}

/** Seconds since the Mac last had keyboard or mouse input, a session's included, or null where that cannot be read. */
async function idleSeconds(): Promise<number | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { timeout: 5_000, maxBuffer: 8 << 20 });
    const m = stdout.match(/"HIDIdleTime" = (\d+)/);
    return m ? Number(m[1]) / 1e9 : null;
  } catch (e: any) { console.error(`[handoff] could not read idle time: ${e.message}`); return null; }
}

/** His last input on this Mac, told apart from what the sessions driving it post (handoff.ts HisInput). */
const hisInput = new HisInput(idleSeconds);

async function opened(row: any): Promise<void> {
  // A screen a session drives is opened with how long he has been away from it, so the session can leave
  // a screen he is using alone.
  const macDrive = row.driver === 'session' && row.target.startsWith('mac-');
  const idle = macDrive ? { idle_s: await hisInput.idle() } : {};
  // Not while he is using the Mac unless he asked for it (handoff.ts inUseRefusal), and never without the banner up telling him.
  if (macDrive) {
    const refusal = inUseRefusal(idle.idle_s ?? null, !!row.requested);
    if (refusal) { console.log(`[handoff] ${row.id}: ${refusal}`); await refuse(row.id, refusal); return; }
    showBanner(row.id, row.note || '');
  }
  if (row.driver === 'session') drives.add(row.id);
  // A session driving Terminal gets a window of its own, so its typing can never land in one that is
  // running something else (another session's prompt, his shell).
  if (row.driver === 'session' && row.target === 'mac-screen' && row.app === 'Terminal') {
    try {
      const before = await loginTtys();
      // `open -a Terminal <folder>` opens a new window at that folder and brings it forward. AppleScript's
      // `do script` would too, but the agent has no Automation grant for Terminal, so it fails.
      await run('/usr/bin/open', ['-a', 'Terminal', process.env.HOME || '/Users/jaredgantt'], { timeout: 10_000 });
      await new Promise((r) => setTimeout(r, 800));   // the new window is drawn before the first screenshot
      // Its shell, to close the window by when the drive ends. Exactly one new one, or none is recorded:
      // a guess could name a window something else opened in the same moment.
      const fresh = [...await loginTtys()].filter((t) => !before.has(t));
      if (fresh.length === 1) terminalWindows.set(row.id, fresh[0]);
      else console.warn(`[handoff] ${row.id}: ${fresh.length} new Terminal shells after opening one, so its window is not closed at the end`);
    } catch (e: any) { await fail(row.id, `could not open a Terminal window: ${e.message}`); return; }
  }
  try {
    // ONE ROW PER SCREEN PER SESSION, kept here rather than by the session's tools, so it holds whatever
    // version of those tools a session is running. A session driving a screen has moved past its ask
    // there; a session asking him for a screen it was driving hands that screen over, so its drive ends.
    if (row.driver === 'session' && row.session) {
      await retireOlder(row.session, row.id, [row.target], 'superseded: the session drove that screen itself');
    }
    if (!row.driver) watchAsk(row.id);
    if (!row.driver && row.session) await endDrives(row.session, row.id, row.target);
    if (!row.driver && row.session) await retireOlder(row.session, row.id);
    if (!row.driver && !(await takeFront(row.target, row.id))) {
      console.log(`[handoff] ${row.id} queued behind another handoff on ${screenOf(row.target)}, which he is working on`);
      await getClient().from('handoffs').update({ status: 'queued', updated_at: new Date().toISOString() }).eq('id', row.id).eq('status', 'new');
      return;
    }
    await publish(row, { status: 'open', ...idle });
  } catch (e: any) { await fail(row.id, `could not screenshot ${row.target}: ${e.message}`); }
}

type ShowDeps = { front(): Promise<string | null>; wins(): Promise<ChromeWin[]>; select(win: string, tab: string): Promise<void>;
  raise(h: Ask): Promise<void>; publish(h: Ask, extra: Record<string, unknown>): Promise<void> };
const macShow: ShowDeps = { front: frontName, wins: () => chromeWins(), publish: (h, extra) => publish(h, extra),
  raise: async (h) => { await screenFor(h.target).raise?.(h); },
  select: async (win, tab) => { await chromeWins([win, tab]); } };

/**
 * HE OPENED IT: the Mac's live view, from this ask's link or push, or from its session. What the ask put up goes back
 * in front, whatever has come up on the Mac since. Which one he opens decides which ask is in front, so a queued
 * one takes the screen from the one there.
 */
export async function showAsk(h: any, soft: boolean, d: ShowDeps = macShow): Promise<string | null> {
  const sb = getClient();
  const what = onShow(h, soft);
  if (what === 'leave') return soft ? null : `handoff is ${h.status}`;
  if (what === 'revive') {
    const { data: newer, error: e } = await sb.from('handoffs').select('id').eq('session', h.session).is('driver', null).in('status', ['new', 'queued', 'open']).limit(1);
    if (e) throw new Error(`could not read the session's other asks: ${e.message}`);
    if (newer?.length) return `expired, and its session has asked again since (${newer[0].id})`;
    const { error } = await sb.from('handoffs').update({ status: 'queued', error: null, updated_at: new Date().toISOString() }).eq('id', h.id).eq('status', 'cancelled');
    if (error) throw new Error(`could not reopen the expired ask: ${error.message}`);
  }
  const front = what === 'show' ? null : await frontAsk(h.target, h.id);
  try {
    if (what !== 'show') await takeFront(h.target, h.id, true);
    return await putUp(h, soft, d, what);
  } catch (e) {
    // It could not be shown: the ask it displaced is in front again, and an expired one is expired again.
    // `promote` is no help here: on a locked Mac it would fail every queued ask in turn.
    const back = async (id: string, was: string, to: Record<string, unknown>) => {
      const { error } = await sb.from('handoffs').update({ ...to, updated_at: new Date().toISOString() }).eq('id', id).eq('status', was);
      if (error) console.error(`[handoff] ${id}: not put back after ${h.id} could not be shown: ${error.message}`);
    };
    if (what === 'revive') await back(h.id, 'queued', { status: 'cancelled', error: ASK_EXPIRED_ERROR });
    if (front) await back(front, 'queued', { status: 'open' });
    throw e;
  }
}
async function putUp(h: any, soft: boolean, d: ShowDeps, what: string): Promise<null> {
  const was = await d.front();
  let tab = '';
  if (h.target === 'mac-chrome' && h.showing?.tab) {
    const to = tabToShow(h.showing, await d.wins(), (h.taps || 0) + (h.typed || 0) > 0);
    if (typeof to === 'object') await d.select(to.win, to.tab);
    if (to === 'gone') console.warn(`[handoff] ${h.id}: the tab it was showing has been closed; showing Chrome as it stands`);
    tab = `, tab ${typeof to === 'object' ? 'put back' : to}`;
  }
  if (!soft) await d.raise(h);
  await d.publish(h, { status: 'open', active_at: new Date().toISOString() });
  watchAsk(h.id);
  console.log(`[handoff] ${h.id} opened by him (${what}): ${was || '?'} was in front, now ${await d.front() || '?'}${tab}`);
  return null;
}

// ONE ACTION AT A TIME ON ONE HANDOFF, in the order they arrived. Two at once each check the screen before either
// has changed it, and the second then lands on whatever the first brought up. An action waiting its turn is
// checked against the screenshot it was made on (`seq`), never the one the action before it made: he had not
// seen that one. A small change (a counter, a typed letter) still lets quick taps on one button through.
const turn = inOrder();
export const act = (a: any): Promise<void> => turn(a.handoff, () => perform(a));

async function perform(a: any): Promise<void> {
  const sb = getClient();
  const { data: h, error: herr } = await sb.from('handoffs').select(`${ASK},status,taps,typed,error`).eq('id', a.handoff).single();
  if (herr) console.error(`[handoff] action ${a.id}: could not read handoff ${a.handoff}: ${herr.message}`);
  const finish = async (fields: Record<string, unknown>) => {
    const { error } = await sb.from('handoff_actions').update({ done_at: new Date().toISOString(), text: null, ...fields }).eq('id', a.id);
    if (error) console.error(`[handoff] action ${a.id} not marked done: ${error.message}`);
  };
  if (h && a.kind === 'show') {
    try { await finish({ error: await showAsk(h, !!a.params?.soft) }); }
    catch (e: any) {
      // The ask stays as it is: he is looking at the live screen either way.
      const why = `could not be put back in front: ${e.message}`;
      (failureIsError(why) ? console.error : console.warn)(`[handoff] ${h.id} ${why}`);
      await finish({ error: why.slice(0, 300) });
    }
    return;
  }
  const ending = a.kind === 'done' || a.kind === 'cancel';
  if (!h || !(h.status === 'open' || (ending && h.status === 'queued'))) { await finish({ error: `handoff is ${h ? h.status : 'missing'}` }); return; }
  if (h.status === 'open') arm(h.id);   // something was done on it: the expiry counts from now
  if (!h.driver && !ending && a.source !== 'session') watchAsk(h.id);
  if (h.status === 'open' && !ending && a.source !== 'session' && !h.driver && a.kind !== 'refresh') nudge(h.id);
  if (ending) {
    const bySession = a.source === 'session';
    try {
      if (!(await updateLive(h.id, { status: a.kind === 'done' ? 'done' : 'cancelled',
        ...(bySession && a.text ? { error: String(a.text).slice(0, 300) } : {}) }))) { await finish({ error: 'the handoff had already ended' }); return; }
    } catch (e: any) {
      console.error(`[handoff] ${h.id} could not be ended: ${e.message}`);
      await finish({ error: `could not be ended: ${e.message}`.slice(0, 300) });
      return;
    }
    await finish({});
    await tellSession(h.id, bySession);
    return;
  }
  const screen = screenFor(h.target);
  // Typing and keys from a session go to the focus it set up itself (a fresh Terminal window, a field it
  // tapped), not to a spot it read off a screenshot, so they are not checked against one: a window that
  // keeps changing (a command's output) would otherwise refuse every keystroke. His are always checked,
  // and so is every tap, whose spot means something only on the screenshot it was measured on.
  const pointed = ['tap', 'hover', 'scroll', 'drag'].includes(a.kind);
  const checked = pointed || ((a.kind === 'text' || a.kind === 'key') && h.driver !== 'session');
  const before = shown.at(h.id, a.seq);
  if (checked) {
    // No screenshot held for it here (this agent restarted while it was open, or many newer ones since): the action could not be
    // checked against what he saw, so nothing is done and he gets the screen as it is now, as when the
    // screen changed. Ending the handoff for it would wake the session over the agent's own restart.
    if (!before) {
      console.log(`[handoff] ${h.id} ${a.kind} dropped: no screenshot held here; sending a fresh one`);
      await finish({ error: 'no screenshot to check against; here is the screen now' });
      try { await publish(h); } catch (e: any) { await fail(h.id, `could not screenshot ${h.target}: ${e.message}`); }
      return;
    }
    try {
      const now = await screen.shot(h);
      const moved = !sameRect(before.full, now.rect);
      const aimed = a.kind === 'tap' && !a.full
        ? { x: (before.rect.x + a.x * before.rect.w - before.full.x) / before.full.w, y: (before.rect.y + a.y * before.rect.h - before.full.y) / before.full.h }
        : null;
      const diff = moved ? { all: 1, near: 1 } : diffAround(before.png, now.png, aimed);
      if (moved || diff.all > CHANGED || diff.near > CHANGED_NEAR) {
        // Not an error: the screen moving under him is ordinary. He gets the screen as it is now.
        console.log(`[handoff] ${h.id} ${a.kind} dropped: the screen changed (${moved ? 'window moved' : `${Math.round(diff.all * 100)}% of it${aimed ? `, ${Math.round(diff.near * 100)}% around the tap` : ''}`})`);
        await finish({ error: 'the screen changed since that screenshot; nothing was done' });
        await publish(h);
        return;
      }
    } catch (e: any) {
      await finish({ error: String(e.message).slice(0, 300) });
      await fail(h.id, `could not check ${h.target} before a ${a.kind}: ${e.message}`);
      return;
    }
  }
  const input = async () => {
    if (pointed) {
      if (!(a.x >= 0 && a.x <= 1 && a.y >= 0 && a.y <= 1)) throw new Error(`${a.kind} outside the screenshot`);
      const rect = a.full ? before!.full : before!.rect, p = a.params || {};
      if (a.kind === 'tap') await screen.tap(h, rect, a.x, a.y, { button: p.button, clicks: p.clicks, modifiers: p.modifiers });
      else if (a.kind === 'hover') await screen.hover(h, rect, a.x, a.y);
      else if (a.kind === 'scroll') await screen.scroll(h, rect, a.x, a.y, String(p.direction), Number(p.amount));
      else await screen.drag(h, rect, a.x, a.y, Number(p.x2), Number(p.y2));
    } else if (a.kind === 'text') await screen.type(h, String(a.text || ''));
    else if (a.kind === 'key') await screen.key(h, String(a.key));
    else if (a.kind === 'view') {
      h.whole = !h.whole;
      await sb.from('handoffs').update({ whole: h.whole }).eq('id', h.id);
    }
  };
  let acted = false;
  try {
    // A session's input on the Mac is marked as its own; his taps on a handoff are his.
    if (h.driver === 'session' && h.target.startsWith('mac-') && (pointed || a.kind === 'text' || a.kind === 'key')) await hisInput.own(input);
    else await input();
    acted = true;
    await finish({});
  } catch (e: any) {
    console.error(`[handoff] ${a.kind} on ${h.target} failed: ${e.message}`);
    await finish({ error: String(e.message).slice(0, 300) });
  }
  if (a.kind !== 'refresh' && a.kind !== 'view') await new Promise((r) => setTimeout(r, SETTLE_MS));
  const count = !acted ? {} : pointed || a.kind === 'key' ? { taps: h.taps + 1 } : a.kind === 'text' ? { typed: h.typed + 1 } : {};
  try { await publish(h, count); }
  catch (e: any) { await fail(h.id, `could not screenshot ${h.target} after a ${a.kind}: ${e.message}`); }
}

/** Answer every handoff for these targets, for the life of the process. */
export function start(targets: string[]): void {
  const unknown = targets.filter((t) => !SCREENS[t]);
  if (unknown.length) throw new Error(`unknown handoff target(s): ${unknown.join(', ')}`);
  if (!targets.length) throw new Error('no handoff targets to answer');
  answering.splice(0, answering.length, ...targets);
  const mine = (row: any) => targets.includes(row.target);
  onInserts('handoffs', opened, 0, mine);
  // A handoff left open across a restart has no screenshot held here: one is taken now, so his next tap
  // is checked against a screen this agent has seen.
  // One already past its expiry is expired instead, without a screenshot.
  getClient().from('handoffs').select(`${ASK},status,created_at,active_at`).in('status', ['open', 'queued']).in('target', targets)
    .order('created_at', { ascending: false })
    .then(async ({ data, error }) => {
      if (error) { console.error(`[handoff] could not read open handoffs at start: ${error.message}`); return; }
      // Asks left across the restart obey the same rules as new ones: each session's newest ask only, and
      // on each screen the newest ask in front with the rest queued (the restart waits for no share to be
      // open, so nobody is in the middle of one).
      const sb = getClient();
      // An ask that expired while this agent was down ends now, quietly, before anything is opened or queued.
      const waiting: any[] = [];
      for (const h of (data || []) as any[]) {
        if (h.driver) { waiting.push(h); continue; }
        const last = await lastActivity(h.id, h.created_at, h.active_at);
        if (askExpired(h, last)) {
          const { error: e } = await sb.from('handoffs').update({ status: 'cancelled', error: ASK_EXPIRED_ERROR, updated_at: new Date().toISOString() })
            .eq('id', h.id).in('status', ['open', 'queued']);
          if (e) console.error(`[handoff] ${h.id} expired but could not be ended at start: ${e.message}`);
          else console.log(`[handoff] ${h.id} expired at start: untouched for ${Math.round((Date.now() - last) / 3_600_000)} h; session ${h.session} not woken`);
          continue;
        }
        watchAsk(h.id, last);
        waiting.push(h);
      }
      const newest = new Map<string, string>(), front = new Set<string>();
      const live: any[] = [];
      for (const h of waiting) {   // newest first
        if (h.driver) { if (h.status === 'open') live.push(h); continue; }
        if (h.session && newest.has(h.session)) {
          await sb.from('handoffs').update({ status: 'cancelled', error: 'superseded: the session asked again',
            updated_at: new Date().toISOString() }).eq('id', h.id).in('status', ['open', 'queued']);
          console.log(`[handoff] ${h.id} superseded at start by ${newest.get(h.session)}`);
          continue;
        }
        if (h.session) newest.set(h.session, h.id);
        const scr = screenOf(h.target);
        if (front.has(scr)) {
          if (h.status === 'open') {
            await sb.from('handoffs').update({ status: 'queued', updated_at: new Date().toISOString() }).eq('id', h.id).eq('status', 'open');
            console.log(`[handoff] ${h.id} queued at start behind a newer handoff on ${scr}`);
          }
          continue;
        }
        front.add(scr);
        if (h.status === 'queued') {
          try {
            await publish(h, { status: 'open', active_at: new Date().toISOString() });
            arm(h.id);
            console.log(`[handoff] ${h.id} opened at start, the newest on ${scr}`);
          } catch (e: any) { await fail(h.id, `could not screenshot ${h.target}: ${e.message}`); }
          continue;
        }
        live.push(h);
      }
      for (const h of live) {
        if (h.driver === 'session') drives.add(h.id);
        const last = await lastActivity(h.id, h.created_at, h.active_at);
        if (h.driver === 'session' && Date.now() - last >= EXPIRE_MS) { expire(h.id).catch((e: any) => console.error(`[handoff] ${h.id}: expiring failed: ${e.message}`)); continue; }
        arm(h.id, last);
        turn(h.id, () => publish(h)).catch((e: any) => console.error(`[handoff] ${h.id}: fresh screenshot at start failed: ${e.message}`));
      }
      // One that ended while this agent was down left the next in line queued.
      for (const t of new Set(targets.map(screenOf))) {
        const any = targets.find((x) => screenOf(x) === t)!;
        await promote(any).catch((e: any) => console.error(`[handoff] opening queued handoffs at start failed: ${e.message}`));
      }
    });
  onInserts('handoff_actions', act, 0, mine);
  beat(targets);
  console.log(`[handoff-agent] answering ${targets.join(', ')}`);
}

/** Every AGENT_BEAT_MS, a `worker_presence` row per target this agent answers (`agentWorker`), so an open on a
 *  screen nobody is answering is refused at once instead of waiting out its step (handoff.ts `agentGone`).
 *  A failed beat is an occurrence; enough in a row to leave the row stale is one error (`beatFailureLevel`). */
function beat(targets: string[]): void {
  let failed = 0;
  const once = async () => {
    const now = new Date().toISOString();
    const { error } = await getClient().from('worker_presence')
      .upsert(targets.map((t) => ({ worker: agentWorker(t), last_seen: now, info: { host: hostname() } })), { onConflict: 'worker' });
    if (!error) {
      if (failed) console.log('[handoff-agent] presence beat working again');
      failed = 0;
      return;
    }
    const level = beatFailureLevel(++failed);
    if (level === 'warn') console.warn(`[handoff-agent] presence beat failed (will retry): ${error.message}`);
    if (level === 'error') console.error(`[handoff-agent] presence beat failed ${failed} times in a row: ${error.message}`);
  };
  once();
  setInterval(once, AGENT_BEAT_MS).unref();
}

// INPUT THROUGH A LIVE SCREEN SHARE (screenAgent.ts) is activity on the handoff it stands beside, the
// share's own handoff or else the ask open on that screen: it keeps it from expiring and counts in its taps
// and typing, as the same input from the tap screen does. Serialized per handoff so no count is lost.
const inputChain = new Map<string, Promise<void>>();
export function shareInput(handoff: string | null, kind: string): void {
  const key = handoff || 'mac';
  const next = (inputChain.get(key) || Promise.resolve()).then(async () => {
    const sb = getClient();
    let id = handoff;
    if (id) {
      const { data } = await sb.from('handoffs').select('status').eq('id', id).maybeSingle();
      if (data?.status !== 'open') id = null;
    }
    id ||= await frontAsk('mac-screen');
    if (!id) return;
    const { data: h } = await sb.from('handoffs').select('taps,typed').eq('id', id).single();
    if (!h) return;
    const count = kind === 'text' ? { typed: (h.typed || 0) + 1 } : { taps: (h.taps || 0) + 1 };
    const { error } = await sb.from('handoffs').update({ ...count, active_at: new Date().toISOString() }).eq('id', id).eq('status', 'open');
    if (error) throw new Error(error.message);
    arm(id);
    watchAsk(id);
    nudge(id);
  }).catch((e: any) => console.error(`[handoff] screen-share input on ${handoff || 'the open handoff'} not recorded: ${e.message}`));
  inputChain.set(key, next);
}

