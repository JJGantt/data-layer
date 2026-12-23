// The Music app on the Mac (README § Apple Music): the edits the Apple Music API refuses — taking songs
// out of a playlist, deleting or renaming a playlist, removing songs from the library. They are made in
// the Mac's Music app through JavaScript for Automation, and iCloud Music Library carries them to every
// device. Only the Mac has the Music app, so these are the one home request no other machine can answer
// (homeRequests MAC_ONLY): while the Mac is asleep or away they fail rather than wait.
//
// The app knows nothing of the API's ids, so these ops name playlists and tracks by the app's own
// persistent ids, which `app_playlists` and `app_playlist` list.
import { execFile } from 'child_process';
import * as homeRequests from './homeRequests.js';
import { appEnv } from './appEnv.js';

export const OPS = ['app_playlists', 'app_playlist', 'remove_from_playlist', 'delete_playlist', 'rename_playlist', 'remove_from_library'] as const;
export type Op = typeof OPS[number];

// Opening the Music app cold and walking a large playlist both take a while.
const RUN_TIMEOUT_MS = 50_000;

const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(',') : [])
  .map((x) => String(x).trim()).filter(Boolean);

/** The caller's side, from any machine. */
export async function musicApp(op: Op, a: Record<string, any>): Promise<string> {
  return homeRequests.ask('music_app', { op, playlist: a.playlist, tracks: list(a.tracks), name: a.name }, 55_000);
}

// Runs inside the Music app's scripting bridge. Each op ends by reading back what it changed, so its
// answer is the app's state afterwards, not the fact that a call returned.
const SCRIPT = String.raw`
function run(argv) {
  const a = JSON.parse(argv[0]);
  const Music = Application('Music');
  const out = (x) => JSON.stringify(x);
  const playlist = () => {
    if (!a.playlist) throw new Error('needs playlist, a persistent id from app_playlists');
    const p = Music.userPlaylists.whose({ persistentID: a.playlist });
    if (!p.length) throw new Error('no playlist with persistent id ' + a.playlist);
    return p[0];
  };
  const tracks = (p) => p.tracks().map((t) => ({ id: t.persistentID(), name: t.name(), artist: t.artist(), album: t.album() }));
  if (a.op === 'app_playlists')
    return out(Music.userPlaylists().filter((p) => p.specialKind() === 'none').map((p) => ({
      id: p.persistentID(), name: p.name(), count: p.tracks.length, smart: p.smart() })));
  if (a.op === 'app_playlist') { const p = playlist(); return out({ name: p.name(), tracks: tracks(p) }); }
  if (a.op === 'rename_playlist') {
    if (!a.name) throw new Error('rename_playlist needs name');
    const p = playlist(); p.name = a.name; return out({ name: p.name() });
  }
  if (a.op === 'delete_playlist') {
    const p = playlist(); const name = p.name(); Music.delete(p);
    return out({ deleted: name, gone: Music.userPlaylists.whose({ persistentID: a.playlist }).length === 0 });
  }
  const want = new Set(a.tracks || []);
  if (!want.size) throw new Error(a.op + ' needs tracks, persistent ids from app_playlist');
  const from = a.op === 'remove_from_playlist' ? playlist() : Music.libraryPlaylists[0];
  if (a.op === 'remove_from_playlist' && from.smart()) throw new Error('a smart playlist cannot be edited');
  // Looked up by id rather than walked: the library holds thousands of tracks, one Apple event each.
  const find = (id) => from.tracks.whose({ persistentID: id })();
  const removed = [];
  for (const id of want) {
    const hit = find(id);
    if (hit.length) { removed.push(hit[0].name() + ' — ' + hit[0].artist()); Music.delete(hit[0]); }
  }
  return out({ removed, still_there: [...want].filter((id) => find(id).length), not_found: want.size - removed.length });
}`;

function osa(args: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', SCRIPT, JSON.stringify(args)], { timeout: RUN_TIMEOUT_MS, env: appEnv() }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`Music app: ${String(stderr || err.message).trim().slice(-300)}`));
      try { resolve(JSON.parse(String(stdout))); } catch { reject(new Error(`Music app gave no answer: ${String(stdout).slice(0, 200)}`)); }
    });
  });
}

/** The answering side, on the Mac. */
export async function local(op: Op, args: Record<string, any>): Promise<string> {
  const r = await osa({ ...args, op });
  if (op === 'app_playlists')
    return 'Playlists in the Music app (persistent id: name):\n' + r.map((p: any) => `${p.id}: ${p.name} · ${p.count} tracks${p.smart ? ' (smart, cannot be edited)' : ''}`).join('\n');
  if (op === 'app_playlist')
    return `${r.name} (${r.tracks.length} tracks, persistent id: song):\n` + r.tracks.map((t: any) => `${t.id}: ${t.name} — ${t.artist} [${t.album}]`).join('\n');
  if (op === 'rename_playlist') {
    if (r.name !== args.name) throw new Error(`the playlist is still named "${r.name}"`);
    return `Renamed to "${r.name}".`;
  }
  if (op === 'delete_playlist') {
    if (!r.gone) throw new Error(`"${r.deleted}" is still in the Music app`);
    return `Deleted the playlist "${r.deleted}".`;
  }
  if (r.still_there.length) throw new Error(`still there after removing: ${r.still_there.join(', ')}`);
  return `Removed ${r.removed.length} ${op === 'remove_from_library' ? 'from the library' : 'from the playlist'}: ${r.removed.join('; ') || 'none'}` +
    (r.not_found ? `. ${r.not_found} id(s) were not there.` : '.');
}
