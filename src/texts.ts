// Jared's texts without the MacBook (README § Texts through Supabase; migration 00402): `texts` holds what the rented
// Mac's Messages received, and a row added to `text_sends` is sent from there. The writer and sender is messages-mcp's
// texts.py. The full history, SMS and files are the `messages` MCP's, on the MacBook.
import { randomUUID } from 'node:crypto';
import { getClient } from './client.js';
import { ValidationError } from './helpers.js';

export const OPS = ['recent', 'thread', 'search', 'send'] as const;
export type Op = typeof OPS[number];
export type Row = {
  thread: string; thread_name: string | null; is_group: boolean; handle: string | null; sender_name: string | null;
  is_from_me: boolean; body: string | null; attachments: { type: string; name: string }[]; reaction: string | null;
  service: string | null; sent_at: string;
};
const FIELDS = 'thread,thread_name,is_group,handle,sender_name,is_from_me,body,attachments,reaction,service,sent_at';
// The caller's wait: longer than the sender's own (it reads back what Messages recorded).
const SEND_WAIT_MS = 60_000;

const when = (iso: string) => new Date(iso).toLocaleString('en-US',
  { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** One message as a line: when, who, what. A reaction's body quotes the message it is on, so its kind says it. */
export function line(r: Row): string {
  const who = r.is_from_me ? 'Jared' : r.sender_name || r.handle || 'unknown';
  const files = (r.attachments || []).map((a) => `[${a.type || 'file'}]`).join(' ');
  const said = r.reaction ? `(${r.reaction.startsWith('-') ? 'took back a reaction' : 'reaction'}) ${r.body || r.reaction}` : (r.body || '').replace(/\uFFFC/g, '').trim();
  return `${when(r.sent_at)}  ${who}: ${[said, files].filter(Boolean).join(' ') || '(no text)'}`;
}

const label = (r: Row) => `${r.thread_name || r.thread}${r.is_group ? ' (group)' : ''}  thread: ${r.thread}`;

/** The conversations of `rows` (newest first), each with its latest message. */
export function conversations(rows: Row[], limit: number): string[] {
  const seen = new Map<string, Row>();
  for (const r of rows) if (!seen.has(r.thread)) seen.set(r.thread, r);
  return [...seen.values()].slice(0, limit).map((r) => `${label(r)}\n  ${line(r)}`);
}

/** `text` as a PostgREST ilike pattern that matches it literally. */
export const literal = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function address(to: unknown): string {
  const v = String(to || '').trim();
  if (/^[^\s@]+@[^\s@]+$/.test(v)) return v;
  const digits = v.replace(/\D/g, '');
  if (/^\+?[\d\s().-]+$/.test(v) && digits.length >= 10) return v.startsWith('+') ? `+${digits}` : digits.length === 10 ? `+1${digits}` : `+${digits}`;
  throw new ValidationError(`${JSON.stringify(v)} is not a phone number or email; pass the person's own, never a name`);
}

/** What the caller is told of a send's end. */
export function sendText(row: { status: string; detail?: string | null }): string {
  const why = row.detail ? `: ${row.detail}` : '';
  if (row.status === 'sent' || row.status === 'delivered') return `Sent (${row.status}).`;
  if (row.status === 'unconfirmed') return `It may or may not have gone${why}. Do not send it again without checking.`;
  return `NOT sent (${row.status})${why}.`;
}

async function read(q: any): Promise<Row[]> {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data || []) as Row[];
}

export async function run(op: Op, a: Record<string, any>, sb: any = getClient()): Promise<string> {
  const limit = Math.min(Math.max(Number(a.limit) || 30, 1), 200);
  const table = () => sb.from('texts').select(FIELDS).order('sent_at', { ascending: false });
  if (op === 'send') {
    const body = String(a.text || '').trim();
    if (!body) throw new ValidationError('send needs `text`');
    return send(address(a.to), body, sb);
  }
  if (op === 'thread') {
    if (!a.thread) throw new ValidationError('thread needs `thread`, exactly as `recent` prints it');
    const rows = await read(table().eq('thread', String(a.thread)).limit(limit));
    return rows.length ? `${label(rows[0])}\n${rows.reverse().map(line).join('\n')}` : 'Nothing from that conversation is kept here.';
  }
  if (op === 'search') {
    if (!a.query) throw new ValidationError('search needs `query`');
    const rows = await read(table().ilike('body', literal(String(a.query))).limit(limit));
    return rows.length ? rows.map((r) => `${label(r)}\n  ${line(r)}`).join('\n') : 'Nothing kept here matches.';
  }
  const rows = await read(table().limit(1000));
  return rows.length ? conversations(rows, limit).join('\n') : 'No texts are kept here yet.';
}

/** Queue a text and wait for its end. One nobody claimed in time is withdrawn, so it cannot go out after the caller
 *  was told it did not. */
export async function send(to: string, body: string, sb: any = getClient(), waitMs = SEND_WAIT_MS): Promise<string> {
  const id = randomUUID();
  return new Promise<string>((resolve) => {
    let settled = false, timer: NodeJS.Timeout, queued = false;
    const finish = (text: string) => { if (settled) return; settled = true; clearTimeout(timer); sb.removeChannel(ch); resolve(text); };
    const ended = (row: any) => { if (row?.finished_at) finish(sendText(row)); };
    const ch = sb.channel(`text-send-${id}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'text_sends', filter: `id=eq.${id}` }, (p: any) => ended(p.new))
      .subscribe(async (status: string) => {
        if (status !== 'SUBSCRIBED' || queued) return;
        queued = true;
        const { error } = await sb.from('text_sends').insert({ id, to_handle: to, body });
        if (error) finish(`NOT sent: ${error.message}`);
      });
    timer = setTimeout(async () => {
      try {
        const gone = await sb.from('text_sends').update({ status: 'expired', claimed_by: 'withdrawn', finished_at: new Date().toISOString() })
          .eq('id', id).is('claimed_by', null).select('id');
        if (gone.error) throw new Error(gone.error.message);
        if (gone.data?.length || !queued) {
          console.error(`[texts] send ${id} was claimed by nothing in ${waitMs / 1000}s; withdrawn`);
          return finish('NOT sent: the rented Mac did not take it. Nothing will go out later.');
        }
        const { data } = await sb.from('text_sends').select('status,detail,finished_at').eq('id', id).maybeSingle();
        if (data?.finished_at) return ended(data);
      } catch (e: any) {
        console.error(`[texts] send ${id}: reading its end failed: ${e.message || e}`);
        return finish(sendText({ status: 'unconfirmed', detail: 'its outcome could not be read' }));
      }
      console.error(`[texts] send ${id} was taken and not finished in ${waitMs / 1000}s`);
      finish(sendText({ status: 'unconfirmed', detail: 'the rented Mac took it and gave no answer' }));
    }, waitMs);
  });
}
