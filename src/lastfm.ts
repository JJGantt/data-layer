// Last.fm (docs/MUSIC-PICKING.md): which artists are like which, from what listeners actually play
// together. Read-only calls that need only an API key: LASTFM_API_KEY in each machine's environment
// (.env on the Mac and the Pi, a Fly secret on jared-voice-worker). The key belongs to his Last.fm
// account, jjg1985.
const API = 'https://ws.audioscrobbler.com/2.0/';

export const configured = (): boolean => !!process.env.LASTFM_API_KEY;

async function call(method: string, params: Record<string, string | number>): Promise<any> {
  const key = process.env.LASTFM_API_KEY;
  if (!key) {
    const msg = 'Last.fm is not configured on this machine: LASTFM_API_KEY not set';
    console.error(`[lastfm] ${msg}`);
    throw new Error(msg);
  }
  const url = new URL(API);
  for (const [k, v] of Object.entries({ ...params, method, api_key: key, format: 'json' })) url.searchParams.set(k, String(v));
  let last = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    const r = await fetch(url);
    const body: any = await r.json().catch(() => ({}));
    if (r.ok && !body.error) return body;
    last = `HTTP ${r.status} ${body.error ? `error ${body.error}: ${body.message}` : ''}`;
    // 29 is rate limiting, 8/11/16 are Last.fm's own transient failures; anything else will not clear.
    if (!(r.status >= 500 || [8, 11, 16, 29].includes(body.error))) break;
  }
  const msg = `Last.fm ${method} -> ${last}`;
  console.error(`[lastfm] ${msg}`);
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
