// YouTube's public side, read the way the site itself is: the watch, results and channel pages carry
// their data as JSON (`ytInitialPlayerResponse`, `ytInitialData`) inside a <script>. A generic
// fetch-to-markdown tool (WebFetch) drops scripts and truncates the 1.5MB page, so it never sees a
// description, chapters or a real video id; parsing that JSON does, with no API key. Works from the
// Mac, the Pi and Fly alike. The owner's own account (history, recommendations) is youtubeAccount.ts.
//
// Transcripts come from the player API asked as the Android app (`transcript`): the caption URLs in
// the WEB player response return an empty body and the web transcript endpoint answers
// FAILED_PRECONDITION, because both want a token only a real browser's player mints, while the
// ANDROID client's caption URLs answer with the timed text, auto-generated tracks included.
// YouTube refuses datacenter addresses (Fly's) with LOGIN_REQUIRED "confirm you're not a bot": the
// player API for every client, and the watch page's player data (`video`) for some videos and not
// others. The home connection (Pi, Mac) is answered. That refusal throws BotBlocked, and
// homeRequests.transcript / homeRequests.video send the request home on it.
// Comments (`comments`) come from the `next` endpoint the watch page itself calls as it scrolls; the
// Data API's commentThreads would need the force-ssl OAuth scope, which the account grant lacks.
import { find, items, render, txt } from './ytParse.js';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function page(url: string): Promise<string> {
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`YouTube answered ${r.status}`);
  return r.text();
}

/** The object literal assigned to `name` in the page, found by brace matching (a regex cannot know
 *  where a 1MB object ends, and the JSON holds braces inside strings). */
function embedded(html: string, name: string): any {
  const at = html.search(new RegExp(`(?:var |window\\[")?${name}"?\\]?\\s*=\\s*\\{`));
  if (at < 0) return null;
  const start = html.indexOf('{', at);
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(html.slice(start, i + 1));
  }
  return null;
}

const clock = (s: number) => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`; };
const clamp = (n: number | undefined, d: number) => Math.max(1, Math.min(50, Math.round(n || d)));

function videoId(s: string): string | null {
  const m = s.match(/(?:v=|youtu\.be\/|shorts\/|live\/)([\w-]{11})/) || s.match(/^([\w-]{11})$/);
  return m ? m[1] : null;
}

/** Videos (and channels, playlists) for a search, in YouTube's order. */
export async function search(query: string, limit?: number): Promise<string> {
  const html = await page(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`);
  return render(items(embedded(html, 'ytInitialData')).filter((it) => it.kind !== 'short').slice(0, clamp(limit, 10)));
}

/** One video: title, channel, length, views, date, the full description and its chapters. */
export async function video(id: string): Promise<string> {
  const v = videoId(id);
  if (!v) return `Not a YouTube video id or URL: ${id}`;
  const html = await page(`https://www.youtube.com/watch?v=${v}&hl=en`);
  const player = embedded(html, 'ytInitialPlayerResponse');
  const d = player?.videoDetails;
  if (!d) {
    if (!player) throw new Error(`YouTube's page for ${v} held no player data`);
    const refusal = `YouTube returned no details for ${v}: ${why(player)}`;
    if (botChecked(player)) throw new BotBlocked(refusal);
    return refusal;
  }
  const micro = player.microformat?.playerMicroformatRenderer || {};
  const chapters = [...find(embedded(html, 'ytInitialData'), 'chapterRenderer')]
    .map((c: any) => `${clock(Math.round(c.timeRangeStartMillis / 1000))} ${txt(c.title)}`);
  return [
    `${d.title}`,
    `id ${d.videoId} | ${d.author} (channel ${d.channelId}) | ${clock(Number(d.lengthSeconds))} | ${Number(d.viewCount).toLocaleString('en-US')} views${micro.publishDate ? ` | published ${micro.publishDate.slice(0, 10)}` : ''}${d.isLiveContent ? ' | live' : ''}`,
    micro.category ? `category ${micro.category}` : '',
    chapters.length ? `\nChapters:\n${[...new Set(chapters)].join('\n')}` : '',
    `\nDescription:\n${d.shortDescription || '(none)'}`,
  ].filter(Boolean).join('\n');
}

/** What YouTube suggests watching after a video (the watch page's side column). */
export async function related(id: string, limit?: number): Promise<string> {
  const v = videoId(id);
  if (!v) return `Not a YouTube video id or URL: ${id}`;
  const data = embedded(await page(`https://www.youtube.com/watch?v=${v}&hl=en`), 'ytInitialData');
  const side = data?.contents?.twoColumnWatchNextResults?.secondaryResults;
  return render(items(side).filter((it) => it.id !== v && it.kind !== 'short').slice(0, clamp(limit, 15)));
}

/** A channel's newest uploads. `channel` is an @handle, a channel id (UC…) or a channel URL. */
export async function channel(channel: string, limit?: number): Promise<string> {
  const c = channel.trim().replace(/^https?:\/\/(www\.)?youtube\.com\//, '').replace(/\/.*$/, '');
  const path = /^UC[\w-]{22}$/.test(c) ? `channel/${c}` : `@${c.replace(/^@/, '')}`;
  const data = embedded(await page(`https://www.youtube.com/${path}/videos?hl=en`), 'ytInitialData');
  const name = txt(data?.metadata?.channelMetadataRenderer?.title) || data?.metadata?.channelMetadataRenderer?.title;
  if (!data) return `No channel at youtube.com/${path}.`;
  const desc = data?.metadata?.channelMetadataRenderer?.description;
  return [`${name || path}${desc ? `\n${desc.slice(0, 400)}` : ''}`, '', 'Newest uploads:',
    render(items(data).filter((it) => it.kind === 'video').slice(0, clamp(limit, 15)))].join('\n');
}

/** YouTube's bot check refusing this machine's address, not the video: another address may be answered. */
export class BotBlocked extends Error {}

const botChecked = (player: any) => player.playabilityStatus?.status === 'LOGIN_REQUIRED' && /bot/i.test(player.playabilityStatus.reason || '');
const why = (player: any) => `${player.playabilityStatus?.status} ${player.playabilityStatus?.reason || ''}`.trim();

const ANDROID = { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 34, hl: 'en' };

const unescape = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** Caption cues (seconds, text) out of YouTube's timedtext XML. The text is escaped twice. */
export function cues(xml: string): { start: number; text: string }[] {
  return [...xml.matchAll(/<text start="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)]
    .map((m) => ({ start: Number(m[1]), text: unescape(unescape(m[2])).replace(/\s+/g, ' ').trim() }))
    .filter((c) => c.text);
}

/** Cues joined into timestamped lines: a new line at every speaker change (auto captions mark one
 *  with `>>`) and otherwise every ~20 seconds, so a 70-minute video is a few hundred lines, not 2,400. */
export function lines(cs: { start: number; text: string }[]): { start: number; text: string }[] {
  const out: { start: number; text: string }[] = [];
  for (const c of cs) {
    const last = out[out.length - 1];
    if (last && !c.text.startsWith('>>') && c.start - last.start < 20) last.text += ' ' + c.text;
    else out.push({ ...c });
  }
  return out;
}

/** A video's captions as timestamped lines: the manual track in `lang` when there is one, else the
 *  auto-generated one. `query` keeps only the lines containing it, each with a line either side. */
export async function transcript(id: string, lang = 'en', query?: string): Promise<string> {
  const v = videoId(id);
  if (!v) return `Not a YouTube video id or URL: ${id}`;
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', { signal: AbortSignal.timeout(20_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip' },
    body: JSON.stringify({ context: { client: ANDROID }, videoId: v }),
  });
  if (!r.ok) throw new Error(`YouTube player API answered ${r.status} for ${v}`);
  const player: any = await r.json();
  const refusal = `YouTube will not play ${v} to the Android client: ${why(player)}`;
  if (botChecked(player)) throw new BotBlocked(refusal);
  if (player.playabilityStatus?.status !== 'OK') throw new Error(refusal);
  const tracks: any[] = player.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (!tracks.length) return `${v} has no captions, manual or auto-generated.`;
  const want = lang.toLowerCase();
  const track = tracks.find((t) => t.languageCode === want && t.kind !== 'asr') || tracks.find((t) => t.languageCode === want);
  const label = (t: any) => `${t.languageCode}${t.kind === 'asr' ? ' (auto)' : ''}`;
  if (!track) return `${v} has no ${lang} captions. Tracks: ${tracks.map(label).join(', ')}`;
  const xml = await (await fetch(String(track.baseUrl).replace(/&fmt=[^&]*/, ''), { signal: AbortSignal.timeout(20_000) })).text();
  const ls = lines(cues(xml));
  if (!ls.length) throw new Error(`the ${label(track)} caption track of ${v} came back empty (${xml.length} bytes)`);
  const at = (l: { start: number; text: string }) => `${clock(Math.floor(l.start))} ${l.text}`;
  const head = `${player.videoDetails?.title || v} | captions ${label(track)}${track.kind === 'asr' ? ': machine-transcribed, so names and words can be wrong, and `>>` marks a change of speaker without saying who' : ''}`;
  if (!query) return `${head}\n\n${ls.map(at).join('\n')}`;
  const q = query.toLowerCase();
  const keep = new Set<number>();
  ls.forEach((l, i) => { if (l.text.toLowerCase().includes(q)) [i - 1, i, i + 1].forEach((j) => j >= 0 && j < ls.length && keep.add(j)); });
  if (!keep.size) return `${head}\n\nNo line contains "${query}".`;
  let prev = -2;
  const out = [...keep].sort((a, b) => a - b).map((i) => { const s = (i > prev + 1 ? '…\n' : '') + at(ls[i]); prev = i; return s; });
  return `${head}\n\nLines containing "${query}", with one either side:\n${out.join('\n')}`;
}

const WEB = { clientName: 'WEB', clientVersion: '2.20251120.01.00', hl: 'en', gl: 'US' };

async function next(body: object): Promise<any> {
  const r = await fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', { signal: AbortSignal.timeout(20_000),
    method: 'POST', headers: { ...HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify({ context: { client: WEB }, ...body }),
  });
  if (!r.ok) throw new Error(`YouTube next answered ${r.status}`);
  return r.json();
}

const token = (o: any): string | undefined => { for (const x of find(o, 'continuationCommand')) return x.token; };

type Comment = { id: string; author: string; text: string; likes: string; when: string; replies: number };

/** One page of comments: each comment's text lives in a `commentEntityPayload` mutation, keyed by
 *  comment id, and the renderers (in order) only point at it. */
function commentPage(j: any): { comments: Comment[]; repliesToken: Map<string, string>; more?: string } {
  const ents = new Map<string, any>();
  for (const m of j?.frameworkUpdates?.entityBatchUpdate?.mutations || [])
    if (m.payload?.commentEntityPayload) ents.set(m.payload.commentEntityPayload.properties.commentId, m.payload.commentEntityPayload);
  const items: any[] = (j?.onResponseReceivedEndpoints || []).flatMap((e: any) =>
    (e.reloadContinuationItemsCommand || e.appendContinuationItemsAction)?.continuationItems || []);
  const comments: Comment[] = [], repliesToken = new Map<string, string>();
  let more: string | undefined;
  for (const it of items) {
    if (it.continuationItemRenderer) { more = token(it.continuationItemRenderer); continue; }
    const vm = it.commentThreadRenderer?.commentViewModel?.commentViewModel || it.commentViewModel;
    const e = vm && ents.get(vm.commentId);
    if (!e) continue;
    comments.push({ id: vm.commentId, author: e.author?.displayName || '?', text: e.properties?.content?.content || '',
      likes: String(e.toolbar?.likeCountNotliked || '').trim() || '0', when: e.properties?.publishedTime || '', replies: Number(e.toolbar?.replyCount || 0) });
    const rt = token(it.commentThreadRenderer?.replies);
    if (rt) repliesToken.set(vm.commentId, rt);
  }
  return { comments, repliesToken, more };
}

/** A video's top comments, YouTube's own "Top" order, each with the first page of its replies. */
export async function comments(id: string, limit?: number): Promise<string> {
  const v = videoId(id);
  if (!v) return `Not a YouTube video id or URL: ${id}`;
  const want = Math.max(1, Math.min(200, Math.round(limit || 30)));
  const section = [...find(await next({ videoId: v }), 'itemSectionRenderer')].find((s: any) => s.sectionIdentifier === 'comment-item-section');
  let tok = token(section);
  if (!tok) return `No comments on ${v} (comments are off, or YouTube showed none).`;
  const threads: Comment[] = [], replyTok = new Map<string, string>();
  while (tok && threads.length < want) {
    const p = commentPage(await next({ continuation: tok }));
    threads.push(...p.comments); p.repliesToken.forEach((t, k) => replyTok.set(k, t));
    tok = p.comments.length ? p.more : undefined;
  }
  const shown = threads.slice(0, want);
  const replies = await Promise.all(shown.map(async (t) => {
    const rt = replyTok.get(t.id);
    return rt ? commentPage(await next({ continuation: rt })).comments : [];
  }));
  const one = (c: Comment, pad = '') => `${pad}${c.author} | ${c.likes} likes | ${c.when}\n${pad}${c.text.replace(/\n+/g, `\n${pad}`)}`;
  return `Top ${shown.length} comments on ${v}, in YouTube's order:\n\n` + shown.map((t, i) => [one(t),
    ...replies[i].map((r) => one(r, '    ↳ ')),
    t.replies > replies[i].length ? `    (${t.replies - replies[i].length} more replies not shown)` : ''].filter(Boolean).join('\n')).join('\n\n');
}
