// The building's downstairs door (ButterflyMX), opened by racing every path to his phone (status-hub
// docs/DOOR.md § Lobby door; tables lobby_races / lobby_events, migration 00219).
//
// `startRace` is the caller's side, from any machine (the front_door tool's `lobby` op): it asks the hub
// (POST /api/lobby/open), which writes the race signed (status-hub lib/rowsign.js) and sends the email.
// Only a signed race is acted on, here or at the hub, since anything holding the service key could
// insert one. `start` is the Mac's side (the
// home agent): it claims each race and, only when the hub's email did not go, sends the iMessage. Both
// messages landing together run two unlock shortcuts at once on the phone, and no race that sent both within
// a second has opened a door as he walked up (status-hub docs/DOOR.md § One message at a time). Only the Mac can send it (Messages.app,
// through the messages MCP over HTTP on this machine, authenticated with MESSAGES_MCP_TOKEN in the home
// agent's environment). There is no fallback for this path: no other
// machine has iMessage, and the race's other paths are what cover the Mac being asleep.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getClient } from './client.js';
import { onInserts } from './realtime.js';
import { verifyHubToken } from './hubsig.js';
import { hubToken, hubUrl } from './hub.js';

const CODEWORD = 'open-lobby-7731';

export async function startRace(reason: string, door: 'main' | 'north' | 'south' = 'main'): Promise<string> {
  const r = await fetch(`${hubUrl()}/api/lobby/open`, {
    method: 'POST', headers: { 'X-Hub-Token': hubToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason, door }), signal: AbortSignal.timeout(20_000),
  });
  const out: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Starting the lobby door race failed: the hub answered ${r.status}${out.error ? `: ${out.error}` : ''}`);
  return `Lobby door: sent (race ${out.id}). It opens when the phone's shortcut runs; the race shows on the hub's elevator page.`;
}

async function setting(key: string): Promise<string> {
  const { data, error } = await getClient().from('app_settings').select('value').eq('key', key).maybeSingle();
  if (error) throw new Error(error.message);
  return String((data as any)?.value ?? '').trim();
}

async function sendImessage(to: string, token: string, text: string): Promise<void> {
  const url = process.env.MESSAGES_MCP_URL || 'http://127.0.0.1:27187/mcp';
  const client = new Client({ name: 'lobby', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  try {
    const r: any = await client.callTool({ name: 'send_message', arguments: { text, to } });
    if (r.isError) throw new Error(`send_message: ${JSON.stringify(r.content).slice(0, 300)}`);
  } finally {
    await client.close().catch(() => {});
  }
}

async function event(race_id: string, row: Record<string, unknown>): Promise<void> {
  const { error } = await getClient().from('lobby_events').insert({ race_id, kind: 'send', path: 'imessage', ...row });
  if (error) console.error(`[lobby] recording the iMessage send for ${race_id} failed: ${error.message}`);
}

/** How long the hub's email gets to be sent before the iMessage goes instead. It takes about a second. */
const EMAIL_WAIT_MS = 5_000;

/** Whether the hub recorded the email for this race as sent. */
export async function emailSent(race_id: string, sb: any = getClient()): Promise<boolean> {
  const { data, error } = await sb.from('lobby_events').select('ok, skipped').eq('race_id', race_id).eq('kind', 'send').eq('path', 'email');
  if (error) throw new Error(`reading the email's send: ${error.message}`);
  return (data || []).some((e: any) => e.ok && !e.skipped);
}

async function answer(race: any): Promise<void> {
  const why = verifyHubToken(race.token, 'lobby_races', [String(race.door || 'main')]);
  if (why) {
    console.error(`[lobby] ${race.id} not sent: the race was not started by the hub (${why})`);
    return;
  }
  try {
    await new Promise((r) => setTimeout(r, EMAIL_WAIT_MS));
    // Not knowing whether the email went counts as not: two messages open the door, none does not.
    const went = await emailSent(race.id).catch((e: any) => { console.error(`[lobby] ${race.id}: ${e.message}; sending the iMessage`); return null; });
    if (went) return event(race.id, { ok: false, skipped: true, error: 'the email went' });
    if (went === false) console.error(`[lobby] ${race.id}: the hub's email was not sent within ${EMAIL_WAIT_MS / 1000}s; sending the iMessage instead`);
    const to = await setting('lobby_imessage_to');
    if (!to) {
      console.log(`[lobby] ${race.id} imessage skipped: app_settings.lobby_imessage_to not set`);
      return event(race.id, { ok: false, skipped: true, error: 'app_settings.lobby_imessage_to not set' });
    }
    const token = process.env.MESSAGES_MCP_TOKEN || '';
    if (!token) {
      console.error(`[lobby] ${race.id} imessage not sent: MESSAGES_MCP_TOKEN is not set for the home agent`);
      return event(race.id, { ok: false, skipped: true, error: 'MESSAGES_MCP_TOKEN not set for the home agent' });
    }
    // Stamped when it was handed to Messages: send_message returns only once delivery is confirmed,
    // which can be twenty seconds after the message has landed.
    const at = new Date().toISOString();
    await sendImessage(to, token, `${CODEWORD} ${race.door || 'main'} ${race.nonce} imessage`);
    await event(race.id, { ok: true, at });
  } catch (e: any) {
    console.error(`[lobby] ${race.id} iMessage send failed: ${e.message || e}`);
    await event(race.id, { ok: false, error: String(e.message || e).slice(0, 300) });
  }
}

/** The Mac's iMessage sender (home agent). It claims at once, being the only machine that can send one, and
 *  waits for the email inside `answer`. */
export const start = () => onInserts('lobby_races', answer, 0);
