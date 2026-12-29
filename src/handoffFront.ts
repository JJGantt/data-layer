/**
 * What a Mac ask has in front, and putting it back there when he opens the Mac's live view from it.
 *
 * An ask puts its app (and Chrome tab) in front when it is made; he looks minutes or hours later, after
 * another session, a notification or his own use of the Mac has put something else there. So the ask records
 * what it was showing (`handoffs.showing`) and opening it (`handoff_actions` kind `show`) brings that back.
 */
import { ASK_EXPIRED_ERROR } from './handoff.js';

export type ChromeTab = { id: string; title: string; url: string };
/** His Chrome's windows, front first, as AppleScript lists them. Its tab ids are Claude in Chrome's. */
export type ChromeWin = { id: string; active: string; tabs: ChromeTab[] };
export type Showing = { app: string | null; title?: string; url?: string; tab?: string;
  /** Every Chrome tab open when it went up: one in front that is not among these opened since. */
  known?: string[] };

/** How CHROME_SCRIPT's error starts when macOS did not give it the process. Nothing has been moved then, so it can be asked again. */
export const NOT_REACHED = 'macOS did not reach Chrome pid';

/**
 * Reads one Chrome's windows (argv: pid), or puts one tab in front within it (argv: pid, window id, tab id); either way
 * it prints the windows afterwards. Through ScriptingBridge because it reaches the process named: with two Chromes
 * running (the YouTube sign-in browser is a second), `Application(<pid>)` in a script is answered by either one.
 */
export const CHROME_SCRIPT = `function run(argv) {
  ObjC.import('ScriptingBridge');
  const app = $.SBApplication.applicationWithProcessIdentifier(Number(argv[0]));
  if (app.isNil() || !app.isRunning) {
    ObjC.import('AppKit');
    const seen = !$.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0])).isNil();
    throw new Error('${NOT_REACHED} ' + argv[0] + ': ScriptingBridge ' + (app.isNil() ? 'has no application for it' : 'says it is not running')
      + ', AppKit ' + (seen ? 'lists it' : 'does not list it'));
  }
  const list = (o, k) => { const a = o.valueForKey(k).get, out = []; for (let i = 0, n = a.isNil() ? 0 : a.count; i < n; i++) out.push(a.objectAtIndex(i)); return out; };
  const v = (o, k) => ObjC.unwrap(o.valueForKey(k));
  const id = (o) => String(v(o, 'id'));
  if (argv[1]) {
    const w = list(app, 'windows').find((x) => id(x) === argv[1]);
    const i = w ? list(w, 'tabs').findIndex((t) => id(t) === argv[2]) : -1;
    if (i < 0) throw new Error('the tab closed as it was being put in front');
    if (v(w, 'minimized')) w.setValueForKey($(false), 'minimized');
    w.setValueForKey($(i + 1), 'activeTabIndex');
    w.setValueForKey($(1), 'index');
  }
  return JSON.stringify(list(app, 'windows').map((w) => {
    const tabs = list(w, 'tabs').map((t) => ({ id: id(t), title: v(t, 'title') || '', url: v(t, 'URL') || '' }));
    return { id: id(w), active: (tabs[v(w, 'activeTabIndex') - 1] || {}).id || '', tabs };
  }));
}`;

/** Why an `osascript` run failed, in one line: Node's own message is the whole script, with the reason after it. */
export function scriptFailure(e: any, seconds: number): string {
  if (e?.killed) return `osascript gave no answer in ${seconds} s`;
  const said = String(e?.stderr || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const why = said.find((l) => l.includes('execution error:')) || said.at(-1);
  return why ? why.replace(/^.*?execution error: (Error: )*/, '') : `osascript exited ${e?.code ?? '?'} and said nothing`;
}

/** What Chrome has in front, as an ask records it. */
export function chromeShowing(app: string | null, wins: ChromeWin[]): Showing {
  const front = wins[0], t = front?.tabs.find((x) => x.id === front.active);
  return { app, ...(t ? { title: t.title.slice(0, 200), url: t.url.slice(0, 500), tab: t.id } : {}), known: wins.flatMap((w) => w.tabs.map((x) => x.id)) };
}

/**
 * The tab to put back in front, or why none is: `front` (it already is), `gone` (closed), `his` (he has worked the
 * ask and a page that opened since is in front: a card form or a bank's check his step opened, which putting the
 * old tab over would hide), `none` (the ask recorded no tab).
 */
export function tabToShow(s: Showing | null, wins: ChromeWin[], worked: boolean): { win: string; tab: string } | 'front' | 'gone' | 'his' | 'none' {
  if (!s?.tab) return 'none';
  const front = wins[0];
  if (front?.active === s.tab) return 'front';
  const home = wins.find((w) => w.tabs.some((t) => t.id === s.tab));
  if (!home) return 'gone';
  if (worked && s.known && front && !s.known.includes(front.active)) return 'his';
  return { win: home.id, tab: s.tab };
}

/**
 * What opening an ask does. `soft` is him coming back to a Mac view he already had open, not asking for this ask:
 * then a step he has started is left as he left it. An expired ask comes back to life, because its session was
 * never told it expired and its link is still in the reply; one that ended any other way is over.
 */
export function onShow(h: { status: string; error?: string | null; driver?: string | null; target: string; taps?: number; typed?: number },
  soft: boolean): 'show' | 'open' | 'revive' | 'leave' {
  if (h.driver || !h.target.startsWith('mac-')) return 'leave';
  if (h.status === 'open') return soft && (h.taps || 0) + (h.typed || 0) > 0 ? 'leave' : 'show';
  if (soft) return 'leave';
  if (h.status === 'queued') return 'open';
  return h.status === 'cancelled' && h.error === ASK_EXPIRED_ERROR ? 'revive' : 'leave';
}

/** What is in front, in words for the session that asked. The address without its query, which can carry a token. */
export function describeShowing(s: Showing | null | undefined): string {
  if (!s?.app && !s?.title) return 'unknown (read the screenshot)';
  const at = s.url ? s.url.replace(/[?#].*$/, '').slice(0, 120) : '';
  return s.title || at ? `${s.app || 'Google Chrome'}, on the tab "${s.title || ''}"${at ? ` (${at})` : ''}` : String(s.app);
}
