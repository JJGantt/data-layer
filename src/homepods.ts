// The HomePods (README § The HomePods). A home-network job (`home_requests` kind `homepods`): the caller
// resolves what to play into catalog song ids here, where the Apple Music tokens are, and the machine at
// home runs homepods/homepods.py, which speaks Apple's Media Remote protocol to the speakers.
import { execFile } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import * as appleMusic from './appleMusic.js';
import * as homeRequests from './homeRequests.js';
import { getClient } from './client.js';
import * as musicQueueEdit from './musicQueueEdit.js';

// homepods.py's answer to `add` when nothing is playing or paused (NOTHING_QUEUED there).
export const NOTHING_QUEUED = 'Nothing is queued to add to.';

export const OPS = ['status', 'play', 'add', 'pause', 'resume', 'next', 'previous', 'volume', 'shuffle', 'repeat', 'seek', 'group', 'ungroup'] as const;
export type Op = typeof OPS[number];

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'homepods');
// Discovery, connecting and the wait for playback to start (up to 15 s) all happen inside one run.
// A play can wait VERIFY_S (15 s) on each speaker it tries as leader, then on each follower and its re-add.
const RUN_TIMEOUT_MS = 75_000;
const PLAY_ASK_MS = 90_000;
// homepods.py's last line when a play only started by handing the lead past a speaker that would not start it.
const STUCK_PREFIX = 'LEADER STUCK: ';
const SLOW_PREFIX = 'SLOW ACK: ';

/** What a successful run's text says went wrong on the way. A speaker that would not take the queue is
 *  a failure the fallback caught (an error); a HomePod that answered the queue command late but started
 *  it is healed by the outcome check, so it is counted as an occurrence (console.warn). */
export function reportNotes(text: string): void {
  for (const l of text.split('\n')) {
    if (l.startsWith(STUCK_PREFIX)) console.error(`[homepods] ${l.slice(STUCK_PREFIX.length)}`);
    else if (l.startsWith(SLOW_PREFIX)) console.warn(`[homepods] ${l.slice(SLOW_PREFIX.length)}; it started the queue anyway`);
  }
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(',') : [])
  .map((x) => String(x).trim()).filter(Boolean);

/** The caller's side, from any machine. */
export async function homepods(op: Op, a: Record<string, any>): Promise<string> {
  const args: Record<string, unknown> = { op, speakers: list(a.speakers) };
  let note = '';
  const sources: string[] = [];
  if (op === 'add') {
    const ids = list(a.song_ids);
    if (!ids.length) return 'add needs `song_ids`.';
    const where = a.where === 'next' ? 'next' : 'end';
    Object.assign(args, { song_ids: ids, where });
    const answer = await homeRequests.ask('homepods', args);
    if (!answer.startsWith('Failed:') && !answer.startsWith(NOTHING_QUEUED)) await logAdd(ids, where, a.why);
    return answer;
  }
  if (op === 'play') {
    let ids = list(a.song_ids);
    if (ids.length) sources.push('songs');
    for (const [kind, id] of [['album', a.album_id], ['playlist', a.playlist_id]] as const) {
      if (!id) continue;
      const r = await appleMusic.trackIds(kind, String(id));
      ids = ids.concat(r.ids);
      sources.push(kind);
      if (r.skipped) note += `\n(${r.skipped} track(s) of ${kind} ${id} have no Apple Music catalog id and were left out.)`;
    }
    if (!ids.length) return 'play needs `song_ids`, `album_id` or `playlist_id`.';
    Object.assign(args, { song_ids: ids, shuffle: a.shuffle, repeat: a.repeat });
  }
  if (op === 'volume' || op === 'seek' || op === 'play') args.value = a.value;
  if (op === 'volume' || op === 'play') Object.assign(args, { level: a.level, exact: a.exact });
  if (op === 'shuffle') args.on = a.on;
  if (op === 'repeat') args.mode = a.mode;
  const answer = await homeRequests.ask('homepods', args, op === 'play' ? PLAY_ASK_MS : undefined);
  if (op === 'play' && !answer.startsWith('Failed:')) await logPlay(args, sources, a.album_id || a.playlist_id, a.why);
  return answer + note;
}

/** The play log (music_plays) that keeps a pick from repeating what was played lately. A failure to
 *  write it does not undo the music already playing, so it is reported rather than thrown. */
async function logPlay(args: Record<string, unknown>, sources: string[], sourceId?: string, why?: Record<string, unknown>[]): Promise<void> {
  try {
    // `why`, from play_music, says why each song was drawn (musicQueue.Why), aligned with song_ids.
    const songs = (await appleMusic.songInfo(args.song_ids as string[])).map((s, i) => (why?.[i] ? { ...s, why: why[i] } : s));
    const { error } = await getClient().from('music_plays').insert({
      speakers: args.speakers, source: sources.length === 1 ? sources[0] : 'mixed', source_id: sourceId || null,
      shuffle: !!args.shuffle, songs });
    if (error) throw new Error(error.message);
  } catch (e: any) {
    console.error(`[homepods] logging the play failed: ${e?.message || e}`);
  }
}

/** Songs added to the queue go onto its play row (musicQueueEdit.noteAdded). Like the play log, a failure
 *  to write it does not undo the songs already queued, so it is reported rather than thrown. */
async function logAdd(ids: string[], where: 'next' | 'end', why?: Record<string, unknown>[]): Promise<void> {
  try {
    const songs = (await appleMusic.songInfo(ids)).map((s, i) => (why?.[i] ? { ...s, why: why[i] } : s));
    await musicQueueEdit.noteAdded(songs, where);
  } catch (e: any) {
    console.error(`[homepods] recording the added songs failed: ${e?.message || e}`);
  }
}

/** The answering side, on the machine at home. Throws what the script reported, so homeRequests
 *  marks the row failed and logs it as an error. */
export function local(args: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(join(DIR, '.venv', 'bin', 'python'), [join(DIR, 'homepods.py'), JSON.stringify(args)],
      { timeout: RUN_TIMEOUT_MS }, (err, stdout, stderr) => {
        let out: any;
        try { out = JSON.parse(String(stdout).trim().split('\n').pop() || ''); } catch { out = undefined; }
        if (out?.ok) {
          reportNotes(String(out.text));
          return resolve(String(out.text));
        }
        reject(new Error(out?.error || `homepods.py ${err ? err.message : 'gave no answer'}${stderr ? `: ${String(stderr).slice(-300)}` : ''}`));
      });
  });
}
