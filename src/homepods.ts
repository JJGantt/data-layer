// The HomePods (README § The HomePods). A home-network job (`home_requests` kind `homepods`): the caller
// resolves what to play into catalog song ids here, where the Apple Music tokens are, and the machine at
// home runs homepods/homepods.py, which speaks Apple's Media Remote protocol to the speakers.
import { execFile } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import * as appleMusic from './appleMusic.js';
import * as homeRequests from './homeRequests.js';

export const OPS = ['status', 'play', 'pause', 'resume', 'next', 'previous', 'volume', 'shuffle', 'repeat', 'seek', 'group', 'ungroup'] as const;
export type Op = typeof OPS[number];

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'homepods');
// Discovery, connecting and the wait for playback to start (up to 15 s) all happen inside one run.
const RUN_TIMEOUT_MS = 45_000;

const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(',') : [])
  .map((x) => String(x).trim()).filter(Boolean);

/** The caller's side, from any machine. */
export async function homepods(op: Op, a: Record<string, any>): Promise<string> {
  const args: Record<string, unknown> = { op, speakers: list(a.speakers) };
  let note = '';
  if (op === 'play') {
    let ids = list(a.song_ids);
    for (const [kind, id] of [['album', a.album_id], ['playlist', a.playlist_id]] as const) {
      if (!id) continue;
      const r = await appleMusic.trackIds(kind, String(id));
      ids = ids.concat(r.ids);
      if (r.skipped) note += `\n(${r.skipped} track(s) of ${kind} ${id} have no Apple Music catalog id and were left out.)`;
    }
    if (!ids.length) return 'play needs `song_ids`, `album_id` or `playlist_id`.';
    Object.assign(args, { song_ids: ids, shuffle: a.shuffle, repeat: a.repeat });
  }
  if (op === 'volume' || op === 'seek') args.value = a.value;
  if (op === 'shuffle') args.on = a.on;
  if (op === 'repeat') args.mode = a.mode;
  return (await homeRequests.ask('homepods', args)) + note;
}

/** The answering side, on the machine at home. Throws what the script reported, so homeRequests
 *  marks the row failed and logs it as an error. */
export function local(args: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(join(DIR, '.venv', 'bin', 'python'), [join(DIR, 'homepods.py'), JSON.stringify(args)],
      { timeout: RUN_TIMEOUT_MS }, (err, stdout, stderr) => {
        let out: any;
        try { out = JSON.parse(String(stdout).trim().split('\n').pop() || ''); } catch { out = undefined; }
        if (out?.ok) return resolve(String(out.text));
        reject(new Error(out?.error || `homepods.py ${err ? err.message : 'gave no answer'}${stderr ? `: ${String(stderr).slice(-300)}` : ''}`));
      });
  });
}
