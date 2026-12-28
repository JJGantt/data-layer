// One edit of one picture by the image model, for the hub's /image-edit page (status-hub docs/IMAGE-EDIT.md).
// The page sends only the part of the photo that was selected; this never sees the rest. Answered as
// `home_requests` kind `image_edit` (homeRequests.ts), by the Mac only: its Codex is signed in to the ChatGPT Plus
// account, and the Pi's is on a free one, whose Codex has no image tool.
//
// The model is reached through Codex's built-in image tool, on the ChatGPT plan, so an edit costs part of the plan's
// allowance and no money. When that allowance is used up, and only then, the edit goes to OpenAI's API instead, on
// Jared's API credits (`viaApi`). Codex runs in a home of its own (HOME), never ~/.codex: it keeps every
// image it makes several times over (a rollout, a generated_images folder, a sqlite history) and deletes none
// of it, so this home is emptied after each run. The login is shared by symlink, since two copies of one
// ChatGPT login break as soon as either refreshes its token.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getClient } from './client.js';
import { ValidationError } from './helpers.js';

export const BUCKET = 'image-edits';
const HOME = path.join(os.homedir(), '.local/share/image-edit/codex-home');
const USER_HOME = path.join(os.homedir(), '.codex');
const SHARED = ['auth.json', 'auth.json.lock'];
export const RUN_MS = 5 * 60_000;

/** What came back about an edit with no picture. `stage` is what the safety system blocked: the request (`input`) or the
 *  picture the model had drawn (`output`). `said` is anything in words beyond the service's one stock sentence. */
export interface Why { stage?: string; categories?: string[]; said?: string }

/** An edit that ended as it should without a picture: the caller's to show, not a machine's failure. */
export class NoEdit extends Error {
  constructor(public code: 'limit' | 'refused', message: string, public resetsAt: number | null = null, public why: Why = {}) { super(message); }
}

/** A run that made no picture and gave no reason known here: a failure, with whatever Codex answered instead. */
export class NoPicture extends Error {
  constructor(message: string, public why: Why = {}) { super(message); }
}

/** The refusal's details. It is JSON, escaped once or more, inside a line of Codex's log. */
function refusal(log: string): Why {
  const at = log.lastIndexOf('moderation_blocked');
  const text = log.slice(Math.max(0, at - 2000), at + 1000).replace(/\\+n/g, ' ').replace(/\\/g, '');
  const why: Why = {};
  const stage = /"moderation_stage":\s*"([^"]+)"/.exec(text);
  if (stage) why.stage = stage[1];
  const cats = /"categories":\s*\[([^\]]*)\]/.exec(text);
  const names = cats ? [...cats[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
  if (names.length) why.categories = names;
  const said = /"message":\s*"([^"]*)"[^{}]*"moderation_blocked"/.exec(text);
  if (said && !said[1].startsWith('Your request was rejected by the safety system.')) why.said = said[1].trim();
  return why;
}

/** What the image model is asked: his words, and what makes the answer fit back where the crop came from. */
export function imagePrompt(words: string): string {
  return `${words.trim()}

The attached image is a rectangle cut out of a larger photo, and the result is put back in exactly the same place. Keep the framing, the scale and the position of everything the same as in the attached image, and return the whole rectangle in the same shape. Change only what is asked for above. Everything else stays as it is, with the same lighting, colours, sharpness and grain, and whatever reaches the edges of the image still meets them at the same points.`;
}

/** What Codex is told: call the tool once, with the prompt passed through unchanged. */
export function wrapper(prompt: string): string {
  return 'Call the image_gen tool exactly once, editing the attached image. Its prompt must be the text between '
    + '<<<IMAGE_PROMPT and IMAGE_PROMPT>>> below, character for character: do not reword, shorten, extend, restructure or '
    + 'add to it. Call it with num_last_images_to_include set to 1, so the attached image is the one edited. Do not load '
    + 'any skill, run no command, and do nothing after it returns: do not save, copy or describe the image.'
    + `\n\n<<<IMAGE_PROMPT\n${prompt}\nIMAGE_PROMPT>>>`;
}

/** Why a run made no picture, from its output, when that is the plan's limit or the model's refusal. */
export function noEdit(log: string, now = new Date()): NoEdit | null {
  const at = /usage_limit_reached[\s\S]*?resets_at\\?":\s*(\d+)/.exec(log);
  if (at) return new NoEdit('limit', 'image limit reached', Number(at[1]) * 1000);
  const said = /hit your usage limit(?:[^\n]*?try again at (?:([A-Z][a-z]{2} \d+)[a-z]*, (\d{4}) )?(\d+:\d\d [AP]M))?/.exec(log);
  if (said) {
    if (!said[3]) return new NoEdit('limit', 'image limit reached');
    const day = said[1] ? `${said[1]}, ${said[2]}` : now.toDateString();
    let t = Date.parse(`${day} ${said[3]}`);
    if (!said[1] && t <= now.getTime()) t += 86400e3;
    return new NoEdit('limit', 'image limit reached', t);
  }
  if (log.includes('usage_limit_reached')) return new NoEdit('limit', 'image limit reached');
  if (log.includes('moderation_blocked')) return new NoEdit('refused', 'the image model refused this edit', null, refusal(log));
  return null;
}

/** HOME ready to run in, its login the machine's own. When Codex has replaced the link with a file (a token
 *  refresh written by rename), the newer login goes back to ~/.codex: only the latest refresh token works. */
export function prepareHome(home = HOME, user = USER_HOME): void {
  fs.mkdirSync(home, { recursive: true });
  for (const name of SHARED) {
    const link = path.join(home, name), target = path.join(user, name);
    const st = fs.lstatSync(link, { throwIfNoEntry: false });
    if (st?.isSymbolicLink() && fs.readlinkSync(link) === target) continue;
    if (st) {
      const mine = fs.statSync(target, { throwIfNoEntry: false });
      if (!st.isSymbolicLink() && name === 'auth.json' && (!mine || st.mtimeMs > mine.mtimeMs)) {
        fs.copyFileSync(link, target);
        console.warn('[image_edit] Codex wrote a login of its own; moved back to ~/.codex and linked again');
      }
      fs.rmSync(link);
    }
    fs.symlinkSync(target, link);
  }
}

/** Everything a run leaves behind, which nothing here reads again. The login links stay. */
export function emptyHome(home = HOME): void {
  for (const name of fs.readdirSync(home)) {
    if (!SHARED.includes(name)) fs.rmSync(path.join(home, name), { recursive: true, force: true });
  }
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; log: string; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let log = '', out = '', late = false;
    const add = (d: Buffer) => { log = (log + d).slice(-400_000); };
    p.stdout.on('data', (d: Buffer) => { add(d); out += d; });   // codex exec prints only its last message here
    p.stderr.on('data', add);
    // The whole group: codex is a node script that starts the real program as a child.
    const timer = setTimeout(() => { late = true; try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* already gone */ } }, timeoutMs);
    p.once('error', (e) => { clearTimeout(timer); reject(e); });
    p.once('close', (code) => {
      clearTimeout(timer);
      if (late) reject(new Error(`the image run took longer than ${timeoutMs / 1000}s: ${log.slice(-600)}`));
      else resolve({ code, log, out: out.trim() });
    });
  });
}

const EXTRA_PATH = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'];

/** Edit the picture `bytes` (a JPEG) as `words` ask → the picture the model made, a PNG of its own size. */
export async function generate(bytes: Buffer, words: string, { home = HOME, codex = process.env.CODEX_BIN || 'codex', timeoutMs = RUN_MS } = {}): Promise<Buffer> {
  prepareHome(home);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-edit-'));
  try {
    const src = path.join(dir, 'part.jpg');
    fs.writeFileSync(src, bytes);
    // The prompt goes before -i, which takes every argument after it as an image.
    const args = ['exec', '--enable', 'image_generation', '--skip-git-repo-check', '--sandbox', 'read-only', '--cd', dir,
      wrapper(imagePrompt(words)), '-i', src];
    const env = { ...process.env, CODEX_HOME: home, PATH: [process.env.PATH, ...EXTRA_PATH].filter(Boolean).join(':') };
    const { code, log, out } = await run(codex, args, env, timeoutMs);
    const why = noEdit(log);
    const root = path.join(home, 'generated_images');
    const made = fs.existsSync(root)
      ? (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.png')).map((f) => path.join(root, f)) : [];
    if (!made.length) {
      if (why) throw why;
      throw new NoPicture(`the image run made no picture (exit ${code}): ${log.slice(-800)}`, code === 0 && out ? { said: out } : {});
    }
    if (made.length > 1) console.warn(`[image_edit] one run made ${made.length} pictures; the last is used`);
    const newest = made.map((f) => ({ f, t: fs.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0].f;
    return fs.readFileSync(newest);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    prepareHome(home);
    emptyHome(home);
  }
}

const API_URL = 'https://api.openai.com/v1/images/edits';
const API_MODEL = 'gpt-image-2.6-sunburst';     // of OpenAI's two current ones, the one for precise edits
const API_KEY_FILE = path.join(os.homedir(), '.config/openai-api-key');
const API_MS = 4 * 60_000;
const API_PIXELS = 1.5e6;                        // what Codex's answers come back with

/** Width and height of a JPEG, from its frame header. */
export function jpegSize(b: Buffer): [number, number] {
  for (let i = 2; i + 9 < b.length && b[i] === 0xff;) {
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('the picture is not a JPEG with a size');
}

/** The size asked of the API for a part of w x h: its shape, about API_PIXELS in all. The API takes edges in multiples of
 *  16 and nothing longer than 3:1. */
export function apiSize(w: number, h: number): string {
  const by16 = (n: number) => Math.round(n / 16) * 16;
  const ratio = Math.min(2.95, Math.max(1 / 2.95, w / h));
  return `${by16(Math.sqrt(API_PIXELS * ratio))}x${by16(Math.sqrt(API_PIXELS / ratio))}`;
}

/** The same edit by OpenAI's API, paid from the API credits. */
export async function viaApi(bytes: Buffer, words: string, { fetchImpl = fetch as typeof fetch, keyFile = API_KEY_FILE, timeoutMs = API_MS } = {}): Promise<Buffer> {
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  const form = new FormData();
  form.set('model', API_MODEL);
  form.set('prompt', imagePrompt(words));
  form.set('size', apiSize(...jpegSize(bytes)));
  form.set('quality', 'high');
  form.set('image', new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }), 'part.jpg');
  const r = await fetchImpl(API_URL, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  if (!r.ok) {
    if (/credit_balance_exhausted|insufficient_quota/.test(text)) throw new NoEdit('limit', 'no API credits', null, { said: 'No API credits' });
    if (text.includes('moderation_blocked')) throw new NoEdit('refused', 'the image model refused this edit', null, refusal(text));
    throw new Error(`OpenAI's API answered ${r.status}: ${text.slice(0, 600)}`);
  }
  const answer = JSON.parse(text), made = answer.data?.[0]?.b64_json;
  if (!made) throw new Error(`OpenAI's API answered without a picture: ${text.slice(0, 600)}`);
  console.log(`[image_edit] made by the API, tokens in ${answer.usage?.input_tokens} out ${answer.usage?.output_tokens}`);
  return Buffer.from(made, 'base64');
}

type Make = (bytes: Buffer, words: string) => Promise<Buffer>;

/** An edit on the plan, or on the API credits while the plan's allowance is used up. Nothing else falls back: a refusal
 *  would be refused again, and a broken Codex is reported rather than paid around. */
export async function edit(bytes: Buffer, words: string, plan: Make = generate, api: Make = viaApi): Promise<Buffer> {
  try { return await plan(bytes, words); }
  catch (limit) {
    if (!(limit instanceof NoEdit) || limit.code !== 'limit') throw limit;
    try { return await api(bytes, words); }
    catch (e: any) {
      if (e instanceof NoEdit && e.code === 'refused') throw e;
      // Out of credits is his to see on the page, beside when the plan is back; any other failure is a fault to report.
      if (!(e instanceof NoEdit)) console.error(`[image_edit] the API fallback failed: ${e.message || e}`);
      throw new NoEdit('limit', limit.message, limit.resetsAt, e instanceof NoEdit ? e.why : {});
    }
  }
}

// One run at a time: emptyHome would delete a second run's files from under it.
let last: Promise<unknown> = Promise.resolve();

const NAME = /^[0-9a-f-]{36}-in\.jpg$/;

/** Answer one request: read the part from the bucket, edit it, store the result → its name there. */
export function local(args: Record<string, unknown>, make: Make = edit, sb: any = getClient()): Promise<string> {
  const mine = last.then(async () => {
    const input = String(args.input || ''), words = String(args.prompt || '').trim();
    if (!NAME.test(input)) throw new ValidationError('no picture to edit');
    if (!words) throw new ValidationError('no edit was asked for');
    const files = sb.storage.from(BUCKET);
    const got = await files.download(input);
    if (got.error) throw new Error(`reading the picture failed: ${got.error.message}`);
    const out = await make(Buffer.from(await got.data.arrayBuffer()), words);
    const name = input.replace(/-in\.jpg$/, '-out.png');
    const put = await files.upload(name, out, { contentType: 'image/png', upsert: true });
    if (put.error) throw new Error(`storing the edit failed: ${put.error.message}`);
    return name;
  });
  last = mine.catch(() => {});
  return mine;
}
