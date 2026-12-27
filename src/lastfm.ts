// Last.fm (docs/MUSIC-PICKING.md): which artists are like which, from what listeners actually play
// together. Read-only calls that need only an API key, from his Last.fm account jjg1985 (API account
// "Home music picker"): LASTFM_API_KEY in the environment (a Fly secret on jared-voice-worker), else
// `api_key` in ~/.config/music/lastfm.json (the Mac and the Pi).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
const API = 'https://ws.audioscrobbler.com/2.0/';

function apiKey(): string | undefined {
  if (process.env.LASTFM_API_KEY) return process.env.LASTFM_API_KEY;
  try { return JSON.parse(readFileSync(`${homedir()}/.config/music/lastfm.json`, 'utf8')).api_key; }
  catch (e: any) { if (e?.code !== 'ENOENT') console.error(`[lastfm] reading ~/.config/music/lastfm.json: ${e?.message || e}`); return undefined; }
}

export const configured = (): boolean => !!apiKey();

// Error 33 refuses every method until the key's account has Pro, so after one the calls stop for an hour.
let refusedUntil = 0, refusedMsg = '';

async function call(method: string, params: Record<string, string | number>): Promise<any> {
  if (Date.now() < refusedUntil) throw new Error(refusedMsg);
  const key = apiKey();
  if (!key) {
    const msg = 'Last.fm is not configured on this machine: no LASTFM_API_KEY and no ~/.config/music/lastfm.json';
    console.error(`[lastfm] ${msg}`);
    throw new Error(msg);
  }
  const url = new URL(API);
  for (const [k, v] of Object.entries({ ...params, method, api_key: key, format: 'json' })) url.searchParams.set(k, String(v));
  let last = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const body: any = await r.json().catch(() => ({}));
    if (r.ok && !body.error) return body;
    last = `HTTP ${r.status} ${body.error ? `error ${body.error}: ${body.message}` : ''}`;
    // 29 is rate limiting, 8/11/16 are Last.fm's own transient failures; anything else will not clear.
    if (!(r.status >= 500 || [8, 11, 16, 29].includes(body.error))) break;
  }
  const msg = `Last.fm ${method} -> ${last}`;
  // Error 33: the API key's account has no Pro subscription, so every method is refused until it does.
  // Callers fall back to Apple's similar artists; it is counted as an occurrence (health WATCHLIST).
  if (/error 33:/.test(last)) { refusedUntil = Date.now() + 3600_000; refusedMsg = msg; console.warn(`[lastfm] ${msg}`); }
  else console.error(`[lastfm] ${msg}`);
  throw new Error(msg);
}

/** Artists like `artist`, most similar first, `match` 0-1. An artist Last.fm does not know answers []. */
export async function similarArtists(artist: string, limit = 100): Promise<{ name: string; match: number }[]> {
  try {
    const r = await call('artist.getsimilar', { artist, limit, autocorrect: 1 });
    return (r.similarartists?.artist || []).map((a: any) => ({ name: String(a.name), match: Number(a.match) || 0 }));
  } catch (e: any) {
    if (/error 6:/.test(e.message)) return [];   // "The artist you supplied could not be found"
    throw e;
  }
}
