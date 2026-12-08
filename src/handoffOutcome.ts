/**
 * Whether a pause in Jared's input on a handoff means its step is done (handoffAgent `nudge`).
 *
 * A session asking for a handoff names the OUTCOME that ends his step (`done_when`, the end state in
 * plain words, and/or `done_url`, part of the address the page reaches). Each time his input goes quiet
 * the agent checks that outcome itself and wakes the session only when it shows: a session woken on every
 * pause re-reads its whole context each time, a cost paid many times per handoff.
 *
 * The check, cheapest first: the page address against `done_url` (no model); otherwise a screenshot
 * judged against `done_when` by a small model on the subscription (`claude -p --model haiku`, with no
 * CLAUDE.md, settings or MCP servers loaded, so a verdict reads about 5k tokens). A check that cannot be
 * made wakes the session, as every pause did before, and the caller reports it.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

export type Outcome = { done_when?: string | null; done_url?: string | null };
export type Verdict = { done: boolean; why: string };
/** What the check can look at; each may throw. `url` answers null where the screen has no address. */
export type Look = {
  url: () => Promise<string | null>;
  shot: () => Promise<Buffer>;
  judge: (png: Buffer, doneWhen: string) => Promise<Verdict>;
};
/** `how` says what decided: `no outcome` (an ask without one), `url`, `judge`, or a failed check
 *  (`url unread`, `judge failed`), which wakes the session and is reported by the caller. */
export type PauseVerdict = { wake: boolean; how: 'no outcome' | 'url' | 'judge' | 'url unread' | 'judge failed'; why: string;
  /** The address could not be read, and the screenshot decided instead. */
  urlError?: string };

/** Whether the address contains the fragment, ignoring case and a trailing slash on either. */
export function urlReached(url: string | null | undefined, fragment: string | null | undefined): boolean {
  if (!url || !fragment) return false;
  const norm = (s: string) => s.trim().toLowerCase().replace(/\/+$/, '');
  const f = norm(fragment);
  return !!f && norm(url).includes(f);
}

/** The judge's one line of JSON, found inside whatever else it wrote. */
export function parseVerdict(text: string): Verdict {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`no JSON in the judge's answer: ${String(text).slice(0, 200)}`);
  const v = JSON.parse(m[0]);
  if (typeof v.done !== 'boolean') throw new Error(`the judge's answer has no done: ${m[0].slice(0, 200)}`);
  return { done: v.done, why: String(v.why || '').slice(0, 300) };
}

export async function pauseVerdict(o: Outcome, look: Look): Promise<PauseVerdict> {
  const when = (o.done_when || '').trim(), frag = (o.done_url || '').trim();
  if (!when && !frag) return { wake: true, how: 'no outcome', why: 'the ask named no outcome' };
  let urlError: string | undefined;
  if (frag) {
    let url: string | null = null;
    try { url = await look.url(); } catch (e: any) { urlError = String(e?.message || e).slice(0, 300); }
    if (urlReached(url, frag)) return { wake: true, how: 'url', why: `the page reached ${url}` };
    if (!when) {
      return url != null
        ? { wake: false, how: 'url', why: `the page is at ${url}, not ${frag} yet` }
        : { wake: true, how: 'url unread', why: `the page address could not be read${urlError ? `: ${urlError}` : ''}` };
    }
  }
  const extra = urlError ? { urlError } : {};
  try {
    const v = await look.judge(await look.shot(), when);
    return { wake: v.done, how: 'judge', why: v.why, ...extra };
  } catch (e: any) {
    return { wake: true, how: 'judge failed', why: String(e?.message || e).slice(0, 300), ...extra };
  }
}

const JUDGE_SYSTEM = 'You judge one screenshot against one expected outcome. Answer only with one line of JSON.';
const JUDGE_MS = 90_000;

function claudeBin(): string {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const found = [path.join(homedir(), '.local/bin/claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude'].find((p) => existsSync(p));
  return found || 'claude';
}

/** The prompt the judge gets for a screenshot saved at `file`. */
export function judgePrompt(file: string, doneWhen: string): string {
  return `Read the image at ${file}. It is a screenshot of a screen Jared was asked to do one step on.
The step is done when: ${doneWhen}
Has that outcome been reached on this screen? A page still loading after the final action was taken counts as reached.
Answer with ONE line of JSON and nothing else: {"done": true|false, "why": "<one short sentence on what the screen shows>"}`;
}

/** A screenshot judged by Haiku through the Claude CLI, on the subscription. */
export async function judgeShot(png: Buffer, doneWhen: string): Promise<Verdict> {
  const dir = await mkdtemp(path.join(tmpdir(), 'handoff-judge-'));
  try {
    const file = path.join(dir, 'screen.png');
    await writeFile(file, png);
    const out = await new Promise<string>((resolve, reject) => {
      const p = execFile(claudeBin(), ['-p', '--model', 'haiku', '--system-prompt', JUDGE_SYSTEM, '--setting-sources', '',
        '--strict-mcp-config', '--tools', 'Read', '--allowedTools', 'Read', '--add-dir', dir, '--output-format', 'text'],
      { cwd: dir, timeout: JUDGE_MS, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
        if (e) reject(new Error(`claude -p failed: ${(String(stdout).trim() || String(stderr).trim() || e.message).slice(0, 300)}`));
        else resolve(stdout);
      });
      p.stdin?.end(judgePrompt(file, doneWhen));
    });
    return parseVerdict(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
