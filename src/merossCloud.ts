/**
 * The meross cloud: the thermostat's route when no machine at home answers (thermostat.ts `cloud`).
 * Works from anywhere, Fly included, because the device keeps its own connection to meross's MQTT
 * broker and the broker relays signed messages to it.
 *
 * Signing in (bin/meross-login, once) returns the account's `userid` and `key`. Those two are all the
 * broker needs and do not expire on their own (a password change replaces the key). They live in
 * data-layer/.env on each machine and as Fly secrets on the voice worker, with the broker host and the
 * thermostat's uuid: MEROSS_USERID, MEROSS_KEY, MEROSS_MQTT_DOMAIN, MEROSS_THERMOSTAT_UUID.
 *
 * The protocol is meross's own, as krahabb/meross_lan documents it (merossclient/cloudapi.py and
 * client/mqtt.py): an HTTP sign-in signed with a fixed app secret, then MQTT over TLS as an "app"
 * client, publishing to /appliance/<uuid>/subscribe and reading the reply on our own topic.
 */
import crypto from 'node:crypto';
import mqtt from 'mqtt';
import { getClient } from './client.js';

const md5 = (...parts: string[]) => crypto.createHash('md5').update(parts.join('')).digest('hex');
const SECRET = '23x17ahWarFH6w29';
const RESEND_MS = 1_500;
const SIGNIN_URL = 'https://iotx-us.meross.com/v1/Auth/signIn';

export type Creds = { userid: string; key: string; token: string; domain: string; mqttDomain: string; email: string };

async function post(url: string, data: Record<string, unknown>, token?: string): Promise<any> {
  const timestamp = Date.now(), nonce = crypto.randomUUID().replace(/-/g, '');
  const params = Buffer.from(JSON.stringify(data)).toString('base64');
  const res = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Basic ${token}` } : {}) },
    body: JSON.stringify({ timestamp, nonce, params, sign: md5(SECRET, String(timestamp), nonce, params) }),
  });
  if (!res.ok) throw new Error(`meross cloud ${url} answered HTTP ${res.status}`);
  const body: any = await res.json();
  if (body.apiStatus || !('data' in body)) throw Object.assign(new Error(`meross cloud ${url}: apiStatus ${body.apiStatus} ${body.info || ''}`.trim()), { body });
  return body.data;
}

export async function signIn(email: string, password: string, mfaCode?: string): Promise<Creds> {
  const req: Record<string, unknown> = { email, password: md5(password), accountCountryCode: 'us', encryption: 1, agree: 0 };
  if (mfaCode) req.mfaCode = mfaCode;
  let data: any;
  try { data = await post(SIGNIN_URL, req); }
  catch (e: any) {
    const domain = e.body?.data?.domain;   // the account lives in another region: sign in there
    if (!domain) throw e;
    data = await post(`${domain}/v1/Auth/signIn`, req);
  }
  for (const k of ['userid', 'key', 'token']) if (!data[k]) throw new Error(`meross sign-in answered without ${k}`);
  return data;
}

export async function devices(c: Creds): Promise<Array<{ uuid: string; devName: string; deviceType: string; onlineStatus: number }>> {
  return post(`${c.domain}/v1/Device/devList`, {}, c.token);
}

function env() {
  getClient();   // loads data-layer/.env into process.env
  const userid = process.env.MEROSS_USERID, key = process.env.MEROSS_KEY, host = process.env.MEROSS_MQTT_DOMAIN, uuid = process.env.MEROSS_THERMOSTAT_UUID;
  if (!userid || !key || !host || !uuid) throw new Error('MEROSS_USERID / MEROSS_KEY / MEROSS_MQTT_DOMAIN / MEROSS_THERMOSTAT_UUID missing on this machine (bin/meross-login)');
  return { userid, key, host, uuid };
}

/** One request to the thermostat through the broker; answers with the reply's payload. */
export async function request(method: 'GET' | 'SET', namespace: string, payload: Record<string, unknown>, timeoutMs = 15_000): Promise<any> {
  const { userid, key, host, uuid } = env();
  const appId = crypto.randomBytes(16).toString('hex');
  const from = `/app/${userid}-${appId}/subscribe`;
  const [hostname, port] = host.split(':');
  const client = await mqtt.connectAsync(`mqtts://${hostname}:${port || 443}`, {
    clientId: `app:${appId}`, username: userid, password: md5(userid, key), protocolVersion: 4,
    reconnectPeriod: 0, connectTimeout: 10_000,
  });
  try {
    await client.subscribeAsync(from, { qos: 1 });
    // The thermostat drops a message now and then, most often in the second or two after it changes
    // state. Every request here is a read or an absolute value, so it is sent again, under a new id,
    // every RESEND_MS until one is answered: a repeated SET sets the same thing twice.
    const ids = new Set<string>();
    let sent = 0;
    const reply = new Promise<any>((resolve, reject) => {
      client.on('message', (_topic, buf) => {
        let m: any; try { m = JSON.parse(buf.toString()); } catch { return; }
        if (!ids.has(m?.header?.messageId)) return;
        if (sent > 1) console.log(`[meross] ${method} ${namespace} answered on attempt ${sent}`);
        if (m.header.method === 'ERROR') reject(new Error(`the thermostat refused ${method} ${namespace} through the meross cloud: ${JSON.stringify(m.payload)}`));
        else resolve(m.payload);
      });
    });
    const send = () => {
      const messageId = md5(crypto.randomUUID()), timestamp = Math.floor(Date.now() / 1000);
      ids.add(messageId); sent++;
      return client.publishAsync(`/appliance/${uuid}/subscribe`, JSON.stringify({
        // meross_lan's header exactly: with triggerSrc 'CloudControl' and a uuid field the device answers
        // GET but silently drops SET.
        header: { messageId, namespace, method, payloadVersion: 1, triggerSrc: 'MerossClient', from, timestamp, timestampMs: 0, sign: md5(messageId, key, String(timestamp)) },
        payload,
      }), { qos: 1 });
    };
    let timer: NodeJS.Timeout | undefined;
    const resend = new Promise<never>((_, reject) => {
      const started = Date.now();
      const tick = () => {
        if (Date.now() - started >= timeoutMs) return reject(new Error(`the thermostat did not answer ${method} ${namespace} through the meross cloud within ${timeoutMs / 1000}s (${sent} attempts)`));
        send().catch(reject);
        timer = setTimeout(tick, RESEND_MS);
      };
      tick();
    });
    try { return await Promise.race([reply, resend]); } finally { clearTimeout(timer); }
  } finally {
    client.end(true);
  }
}
