import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getClient } from './client.js';
import { ValidationError, uuid } from './helpers.js';

// Showing Jared an image: a mockup a session drew, a chart, a photo looked up for him.
//
// The image goes into the private `shared-images` bucket and the hub serves it at /img/<name> behind
// its login. The tool hands back a markdown image line; a reply carrying it is drawn inline by the
// hub's markdown renderer on the phone and by Markdown.swift on the watch, and a tap opens it full
// screen. A link outside the app (Safari, a text) reaches the hub's login page, not the picture.

export const BUCKET = 'shared-images';

const TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const EXT: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
};
const MAX_BYTES = 15 * 1024 * 1024;

/** The hub address the image is served from. Absolute, so the line is a working link anywhere it lands. */
export function hubBase(): string {
  return (process.env.HUB_URL || 'https://jared-status-hub.fly.dev').replace(/\/+$/, '');
}

/** `![caption](url)`, with the characters that would end either half taken out of the caption. */
export function imageMarkdown(name: string, caption: string): string {
  const alt = caption.replace(/[\[\]\n\r]+/g, ' ').trim();
  return `![${alt}](${hubBase()}/img/${name})`;
}

async function load(src: { path?: string; url?: string }): Promise<{ bytes: Buffer; type: string }> {
  if (src.path) {
    const type = TYPES[path.extname(src.path).toLowerCase()];
    if (!type) throw new ValidationError(`not an image file this can share (jpg, png, webp, gif — render an svg to png first): ${src.path}`);
    try {
      return { bytes: await readFile(src.path), type };
    } catch (e: any) {
      // The caller's to correct, so an occurrence, not an error. The path goes on its own line because the
      // responder counts a report by its first line: every missing file is then one count, not one per name.
      if (e?.code === 'ENOENT') throw new ValidationError(`there is no image file at that path on this machine; make it first, then share it:\n${src.path}`);
      throw e;
    }
  }
  const url = String(src.url || '');
  if (!/^https?:\/\//i.test(url)) throw new ValidationError('give `path` (a file on this machine) or `url` (an http(s) image address)');
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new ValidationError(`fetching the image failed: HTTP ${r.status} from ${url}`);
  const type = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!EXT[type]) throw new ValidationError(`that address is not an image (it answered ${type || 'no content type'}); find the image's own address`);
  return { bytes: Buffer.from(await r.arrayBuffer()), type };
}

/** Upload one image → its name in the bucket, served by the hub at /img/<name>. */
export async function storeImage(src: { path?: string; url?: string }): Promise<string> {
  const { bytes, type } = await load(src);
  if (!bytes.length) throw new ValidationError('the image is empty');
  if (bytes.length > MAX_BYTES) throw new ValidationError(`the image is ${(bytes.length / 1048576).toFixed(1)} MB; the limit is 15 MB — shrink it first`);
  const name = uuid() + EXT[type];
  await putWithRetry(name, () => getClient().storage.from(BUCKET).upload(name, bytes, { contentType: type, upsert: false }), undefined, bytes.length);
  return name;
}

type PutError = { name?: string; message: string; status?: number | string; originalError?: unknown } | null;

/** What an upload failed with, down to the socket: `fetch failed` alone says only that no answer came, and
 *  the reason (a reset, a name that did not resolve, a timeout) is in the causes under it. The HTTP status when
 *  there was an answer, and how long the try ran and how much it was sending, which tell a dropped connection
 *  from a slow one. */
export function putFailure(e: NonNullable<PutError>, ms?: number, bytes?: number): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const add = (x: any) => {
    if (!x || typeof x !== 'object' || seen.has(x)) return;
    seen.add(x);
    const text = [x.code, x.message].filter((v) => v && v !== e.message).join(' ');
    if (text && !parts.includes(text)) parts.push(text);
    if (Array.isArray(x.errors)) x.errors.forEach(add);   // every address tried (AggregateError)
    add(x.cause);
  };
  add(e.originalError);
  if (Number(e.status)) parts.push(`HTTP ${e.status}`);
  if (ms != null) parts.push(`after ${ms} ms`);
  if (bytes != null) parts.push(`sending ${bytes} bytes`);
  return parts.length ? `${e.message}: ${parts.join(', ')}` : e.message;
}

/** A failure the network or the server may not repeat: no answer at all (the Mac's link stalls for a
 *  few seconds at a time) or a 5xx. A 4xx is the request itself and is never retried. */
function transient(e: NonNullable<PutError>): boolean {
  const status = Number(e.status);
  return !status || status >= 500;
}

/** One storage request, tried again after each of `delays` ms when it fails in a transient way. A retry answered
 *  409 means the earlier attempt landed and only its answer was lost, which is success. A failure the retry heals
 *  is an occurrence (console.warn); one that outlasts every retry is thrown as `failed`, for the caller to report. */
async function withRetry<R extends { error: PutError }>(doing: string, failed: string, healed: string, run: () => Promise<R>, delays: number[], bytes?: number): Promise<R> {
  let first: NonNullable<PutError> | null = null;
  let why = '';   // the first failure in full
  for (let attempt = 0; ; attempt++) {
    const began = Date.now();
    const got = await run();
    const { error } = got;
    if (!error || (first && Number(error.status) === 409)) {
      if (first) console.warn(`[images] ${doing} failed (${why}); ${healed} on try ${attempt + 1}`);
      return got;
    }
    const failure = putFailure(error, Date.now() - began, bytes);
    if (!first) { first = error; why = failure; }
    if (!transient(error) || attempt >= delays.length) {
      throw new Error(`${failed}: ${failure}${attempt ? ` (after ${attempt + 1} tries)` : ''}`);
    }
    await new Promise((r) => setTimeout(r, delays[attempt]));
  }
}

const DELAYS = [1000, 3000];

/** Upload, with withRetry's retries. */
export async function putWithRetry(name: string, put: () => Promise<{ error: PutError }>, delays = DELAYS, bytes?: number): Promise<void> {
  await withRetry(`storing ${name}`, 'could not store the image', 'stored', put, delays, bytes);
}

/** Download, with withRetry's retries → the file's bytes. */
export async function getWithRetry(name: string, get: () => Promise<{ data: Blob | null; error: PutError }>, delays = DELAYS): Promise<Buffer> {
  const { data } = await withRetry(`reading ${name}`, `could not read ${name}`, 'read', get, delays);
  return Buffer.from(await data!.arrayBuffer());
}

/** Upload one image → the markdown line that shows it. */
export async function shareImage(src: { path?: string; url?: string }, caption = ''): Promise<string> {
  return imageMarkdown(await storeImage(src), caption);
}
