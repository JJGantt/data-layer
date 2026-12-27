import { createSign } from 'node:crypto';
import { getClient } from './client.js';
import { ValidationError } from './helpers.js';

// Human names for positions, from the Apple Maps Server API: the street address at a spot and, when Apple
// knows one there, the business or landmark. Used by `get_location` so an answer says "at Publix on Beach
// Blvd", not a pair of coordinates.
//
// Apple has no "what is at this point" call for businesses, and every search needs a query. So the businesses
// come from several searches confined to a small box around the point (`searchRegionPriority: required`;
// without it a search ranks the whole city and returns businesses kilometres away): the reverse-geocoded
// street, which finds what is listed on it, and generic TERMS, which find what is listed on a side or
// service road the street search misses. Every POI
// within POI_M is kept, nearest first, up to MAX_POI: several businesses share one address in a plaza, and
// which of them he was in is the reader's call, not this code's. Transit stops are dropped (one sits on every
// road). A miss is cached too (poi null), so each spot costs its calls once, for every machine
// (`place_names`, 00183).
//
// Credentials: MAPS_KEY_ID and MAPS_PRIVATE_KEY (the .p8's PEM, newlines as \n) in each machine's
// environment — data-layer/.env on the Mac and the Pi, Fly secrets on jared-voice-worker — with MAPS_TEAM_ID.
// A Maps key is a MapKit JS key tied to a Maps ID (README § Place names). Without them, no names: callers
// fall back to coordinates and the failure is logged as an error.

const API = 'https://maps-api.apple.com/v1';
const POI_M = 60;             // a business further than this from the point is not "where he was"
const MAX_POI = 3;
const TERMS = ['business', 'store', 'restaurant', 'service', 'office'];
const BOX_M = 150;            // half-width of the search box; POI_M then filters inside it
const PARALLEL = 4;

/** `poi`: the businesses at the spot, nearest first, joined with ' / ' (one when there is only one). */
export interface Place { address: string | null; poi: string | null; area: string | null }

const keyOf = (lat: number, lon: number) => `${lat.toFixed(4)},${lon.toFixed(4)}`;

function metres(a: { latitude: number; longitude: number }, lat: number, lon: number): number {
  const r = Math.PI / 180, dLat = (lat - a.latitude) * r, dLon = (lon - a.longitude) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * r) * Math.cos(lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371e3 * Math.asin(Math.sqrt(h));
}

let token: { value: string; until: number } | null = null;
let warned = false;

function configured(): boolean {
  const ok = !!(process.env.MAPS_KEY_ID && process.env.MAPS_PRIVATE_KEY && process.env.MAPS_TEAM_ID);
  if (!ok && !warned) { warned = true; console.error('[places] MAPS_KEY_ID / MAPS_PRIVATE_KEY / MAPS_TEAM_ID not set: no place names'); }
  return ok;
}

async function accessToken(): Promise<string> {
  if (token && token.until > Date.now() + 60e3) return token.value;
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b({ alg: 'ES256', kid: process.env.MAPS_KEY_ID, typ: 'JWT' });
  const body = b({ iss: process.env.MAPS_TEAM_ID, iat: now, exp: now + 3600, scope: 'server_api' });
  const pem = process.env.MAPS_PRIVATE_KEY!.replace(/\\n/g, '\n');
  const sig = createSign('SHA256').update(`${head}.${body}`).sign({ key: pem, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const r = await fetch(`${API}/token`, { headers: { Authorization: `Bearer ${head}.${body}.${sig}` }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Apple Maps token: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const j: any = await r.json();
  token = { value: j.accessToken, until: Date.now() + (j.expiresInSeconds ?? 1800) * 1000 };
  return token.value;
}

async function call(path: string, params: Record<string, string>): Promise<any> {
  const r = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${await accessToken()}` }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Apple Maps ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

/** An address or place name as coordinates, for a reminder tied to a place. `near` biases the search toward
 *  where he is, so 'the Publix on Beach' finds the local one. Throws when Maps is not configured or finds nothing. */
export async function geocode(q: string, near?: { lat: number; lon: number }): Promise<{ lat: number; lon: number; address: string }> {
  if (!configured()) throw new Error('Apple Maps credentials are not set on this machine: cannot look up a place');
  const params: Record<string, string> = { q, lang: 'en-US' };
  if (near) params.searchLocation = `${near.lat},${near.lon}`;
  // /search takes addresses and business names alike, ranked near `searchLocation`; /geocode is addresses only
  // and will match 'Publix on Beach Blvd' to a Publix Road in another town.
  let hit = (await call('/search', params)).results?.[0];
  if (!hit?.coordinate) hit = (await call('/geocode', params)).results?.[0];
  if (!hit?.coordinate) throw new ValidationError(`no place found for "${q}"; give a fuller address`);
  const lines: string[] = hit.formattedAddressLines ?? [];
  const address = [hit.poiCategory ? hit.name : null, lines.join(', ') || hit.name].filter(Boolean).join(', ').replace(/\s+/g, ' ');
  return { lat: hit.coordinate.latitude, lon: hit.coordinate.longitude, address };
}

/** Ask Apple what is at one point. */
export async function lookUp(lat: number, lon: number): Promise<Place> {
  const rev = await call('/reverseGeocode', { loc: `${lat},${lon}`, lang: 'en-US' });
  const a = rev.results?.[0];
  const s = a?.structuredAddress ?? {};
  const street = s.fullThoroughfare ?? a?.name ?? null;
  const area = s.areasOfInterest?.[0] ?? s.subLocality ?? null;
  const dLat = BOX_M / 111_320, dLon = BOX_M / (111_320 * Math.cos(lat * Math.PI / 180));
  const box = [lat + dLat, lon + dLon, lat - dLat, lon - dLon].map((x) => x.toFixed(6)).join(',');
  const found = await Promise.all([...(street ? [street] : []), ...TERMS].map((q) =>
    call('/search', { q, searchRegion: box, searchRegionPriority: 'required', resultTypeFilter: 'Poi', lang: 'en-US' })));
  const byName = new Map<string, { name: string; m: number; line: string | null }>();
  for (const p of found.flatMap((f) => f.results ?? [])) {
    if (!p.coordinate || p.poiCategory === 'PublicTransport') continue;
    const m = metres(p.coordinate, lat, lon);
    if (m <= POI_M && !(byName.get(p.name)?.m! <= m)) byName.set(p.name, { name: p.name, m, line: p.formattedAddressLines?.[0] ?? null });
  }
  const near = [...byName.values()].sort((x, y) => x.m - y.m).slice(0, MAX_POI);
  const poi = near.length ? near.map((p) => p.name).join(' / ') : null;
  // Reverse geocoding interpolates house numbers along a road and can name a spot hundreds of metres down it;
  // a business's own listed address is exact, so the nearest one's address wins when there is one.
  const address = near[0]?.line
    ? [near[0].line, s.locality, s.administrativeAreaCode].filter(Boolean).join(', ')
    : [street, s.locality, s.administrativeAreaCode].filter(Boolean).join(', ') || null;
  return { address, poi, area };
}

/** Names for many points, from the shared cache where it has them and Apple where it does not.
 *  Returns null when the Maps key is not configured or Apple cannot be reached. */
export async function placesFor(points: { lat: number; lon: number }[]): Promise<Map<string, Place> | null> {
  if (!points.length || !configured()) return null;
  const keys = [...new Set(points.map((p) => keyOf(p.lat, p.lon)))];
  const out = new Map<string, Place>();
  const db = getClient();
  const { data, error } = await db.from('place_names').select('key,address,poi,area').in('key', keys);
  if (error) console.error(`[places] cache read: ${error.message}`);
  for (const r of data ?? []) out.set(r.key, { address: r.address, poi: r.poi, area: r.area });
  const missing = keys.filter((k) => !out.has(k));
  try {
    for (let i = 0; i < missing.length; i += PARALLEL) {
      const batch = missing.slice(i, i + PARALLEL);
      const got = await Promise.all(batch.map((k) => { const [la, lo] = k.split(',').map(Number); return lookUp(la, lo); }));
      batch.forEach((k, j) => out.set(k, got[j]));
      const rows = batch.map((k, j) => ({ key: k, ...got[j] }));
      const w = await db.from('place_names').upsert(rows);
      if (w.error) console.error(`[places] cache write: ${w.error.message}`);
    }
  } catch (e) {
    console.error(`[places] ${(e as Error).message}`);
    if (!out.size) return null;
  }
  return out;
}

export function placeKey(lat: number, lon: number): string { return keyOf(lat, lon); }

/** One place as words: the businesses there, if any, then the address. */
export function placeText(p: Place | undefined): string | null {
  if (!p || (!p.poi && !p.address)) return null;
  return [p.poi, p.address].filter(Boolean).join(', ');
}
