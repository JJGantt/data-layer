import { readFileSync } from 'node:fs';
import { getClient } from './client.js';
import { now, ValidationError } from './helpers.js';
import * as lists from './lists.js';

// Saving the audio of the command being answered onto a list item: a song idea played into the phone
// or the watch. The cut, the storage and the playback are the hub's (status-hub /api/list-recordings);
// this only says which command and which item.
//
// Which command: the voice worker writes the in-flight request's id to the file DATA_REQ_FILE names,
// re-read on every call, for the same reason DATA_TS_FILE is a file (helpers.ts now()): this server runs
// warm for the worker's whole life, so a value in its environment would be the first command's for ever.

function currentRequest(): string | null {
  const f = process.env.DATA_REQ_FILE;
  if (!f) return null;
  try { return readFileSync(f, 'utf8').trim() || null; } catch { return null; }
}

export interface SaveOpts { after?: string; start_s?: number }

/** → a line for the model saying what was saved, or what to do instead. */
export async function saveRecording(itemPrefix: string, listId: string | null, opts: SaveOpts): Promise<string> {
  const requestId = currentRequest();
  if (!requestId) throw new ValidationError('there is no voice command in flight to take a recording from — this only works on a spoken command from the phone or the watch');
  const hub = process.env.HUB_URL || 'https://jared-status-hub.fly.dev';
  const token = process.env.HUB_TOKEN;
  if (!token) throw new Error('HUB_TOKEN is not set for the data server, so it cannot reach the hub');
  const id = await lists.resolveListItemId(listId, itemPrefix);
  if (!id) return `No item matched id '${itemPrefix}'${listId ? ` on '${listId}'` : ''}.`;
  const body: Record<string, unknown> = { request_id: requestId, item_id: id };
  if (opts.start_s != null) body.start_s = Number(opts.start_s);
  else if (opts.after) body.after = String(opts.after);
  const r = await fetch(`${hub}/api/list-recordings`, {
    method: 'POST', headers: { 'X-Hub-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(180_000),
  });
  const out: any = await r.json().catch(() => ({}));
  if (r.status === 422) {
    return `Nothing saved: ${out.error}. The recording's words with their start times (seconds) are below — `
      + `call again with \`start_s\` set to the END of the marker word (the next word's time), not \`after\`:\n${out.words}`;
  }
  if (!r.ok) throw new Error(`hub could not save the recording (${r.status}): ${out.error || 'no detail'}`);
  const rec = out.recording || {};
  const len = rec.dur ? `${Math.round(rec.dur)}s` : 'a';
  const starts = out.starts_with ? ` It starts: "${out.starts_with}…"` : '';
  return `Saved ${len} recording (cut at ${rec.start_s}s) — the item now holds ${out.count}.${starts}`;
}

// Taking a recording off an item is reversible (00228): the entry moves to `removed_recordings` and its
// audio stays in storage until the hub's purge (status-hub lib/jobs.js) deletes it seven days later.
// A recording is named by `recordingId` — the 8 characters get_lists prints beside it.

async function findRecording(itemPrefix: string, listId: string | null, recId: string, field: 'recordings' | 'removed_recordings') {
  const id = await lists.resolveListItemId(listId, itemPrefix);
  if (!id) return { error: `No item matched id '${itemPrefix}'${listId ? ` on '${listId}'` : ''}.` };
  const { data, error } = await getClient().from('list_items').select('id,title,text,recordings,removed_recordings').eq('id', id).single();
  if (error) throw new Error(`reading item ${id}: ${error.message}`);
  const all = ((data as any)[field] || []) as { path: string }[];
  const hits = all.filter(r => lists.recordingId(r) === String(recId).trim().toLowerCase());
  if (hits.length !== 1) {
    const have = all.map(lists.recordingId).join(', ') || 'none';
    throw new ValidationError(`no ${field === 'recordings' ? '' : 'removed '}recording '${recId}' on that item (it has: ${have}) — pass an id exactly as get_lists prints it`);
  }
  return { id, item: data as any, path: hits[0].path };
}

export async function removeRecording(itemPrefix: string, listId: string | null, recId: string): Promise<string> {
  const f = await findRecording(itemPrefix, listId, recId, 'recordings');
  if ('error' in f) return f.error!;
  const { data, error } = await getClient().rpc('detach_list_recording',
    { p_item: f.id, p_path: f.path, p_removed_at: now(), p_updated: now() });
  if (error) throw new Error(`detach_list_recording: ${error.message}`);
  if (!data) throw new Error(`recording ${recId} was on item ${f.id} but the detach found nothing to move`);
  const left = (f.item.recordings || []).length - 1;
  return `Removed recording ${recId} from **${f.item.title || f.item.text}** — it now holds ${left}. `
    + `The audio is kept for 7 days; restore_recording with the same id puts it back.`;
}

export async function restoreRecording(itemPrefix: string, listId: string | null, recId: string): Promise<string> {
  const f = await findRecording(itemPrefix, listId, recId, 'removed_recordings');
  if ('error' in f) return f.error!;
  const { data, error } = await getClient().rpc('restore_list_recording', { p_item: f.id, p_path: f.path, p_updated: now() });
  if (error) throw new Error(`restore_list_recording: ${error.message}`);
  if (!Array.isArray(data)) throw new Error(`recording ${recId} was removed from item ${f.id} but the restore found nothing to move`);
  return `Restored recording ${recId} to **${f.item.title || f.item.text}** — it now holds ${data.length}.`;
}
