/**
 * One Govee lamp with sections: straight over the home network from a machine that is on it (goveeLan.ts), and over the
 * Govee app's own MQTT channel (govee-mcp README § Overview), which works from any machine, acknowledges every command, and
 * is the only one that reads the sections. The credentials are govee-mcp's: GOVEE_IOT_JSON on Fly, else
 * ~/.config/govee/iot.json.
 *
 * Sections are set with the lamp's BLE packets, sent inside `ptReal`: 20 bytes, the last the XOR of the rest.
 *   33 05 15 01 R G B 00 00 00 00 00 <mask lo> <mask hi>   colour of the sections in the mask
 *   33 05 15 02 <percent> <mask lo> <mask hi>              their brightness
 * A `status` read answers with the same state as `aa` packets: `aa a5 <n>` holds three sections of
 * [brightness, R, G, B] each, and `aa 05 <mode> …` the mode, 0x15 being plain colour.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import mqtt from 'mqtt';
import { getClient } from './client.js';
import { GoveeLan, type LanStatus } from './goveeLan.js';

export type Rgb = [number, number, number];
export type Before = {
  on: boolean; brightness: number; kelvin: number; color: { r: number; g: number; b: number };
  mode: number[];                       // the `aa 05` packet's bytes after the 05
  sections: [number, number, number, number][];
};

/** The H6072 has eight; its status packets have room for nine and the ninth is not a section. */
export const SECTIONS = 8;
const COLOR_MODE = 0x15;
const ACK_MS = 3_000;
const TAKE_MS = 1_200;                    // it shows a change in its readings 0.1 to 1 s after taking it

export function packet(...bytes: number[]): string {
  const b = [...bytes, ...Array(19 - bytes.length).fill(0)];
  return Buffer.from([...b, b.reduce((x, v) => x ^ v, 0)]).toString('base64');
}

/** One packet per distinct value, naming every section that has it. */
function grouped<T>(values: T[], make: (v: T, mask: number) => string): string[] {
  const masks = new Map<string, [T, number]>();
  values.forEach((v, i) => {
    const k = JSON.stringify(v);
    masks.set(k, [v, (masks.get(k)?.[1] ?? 0) | (1 << i)]);
  });
  return [...masks.values()].map(([v, m]) => make(v, m));
}
export const colorPackets = (frame: Rgb[]) =>
  grouped(frame, (c, m) => packet(0x33, 5, COLOR_MODE, 1, ...c, 0, 0, 0, 0, 0, m & 255, m >> 8));
export const brightnessPackets = (percents: number[]) =>
  grouped(percents, (p, m) => packet(0x33, 5, COLOR_MODE, 2, p, m & 255, m >> 8));

export function parseStatus(reply: any): Before {
  const packets = (reply.op?.command ?? []).map((c: string) => [...Buffer.from(c, 'base64')]);
  const sections: Before['sections'] = [];
  let mode: number[] = [];
  for (const p of packets as number[][]) {
    if (p[0] !== 0xaa) continue;
    if (p[1] === 5) mode = p.slice(2, 19);
    if (p[1] === 0xa5) for (let k = 0; k < 3; k++) sections[(p[2] - 1) * 3 + k] = p.slice(3 + 4 * k, 7 + 4 * k) as any;
  }
  const s = reply.state;
  if (!s || sections.filter(Boolean).length < SECTIONS) throw new Error(`the lamp's status has no sections: ${JSON.stringify(reply).slice(0, 400)}`);
  return { on: s.onOff === 1, brightness: s.brightness, kelvin: s.colorTemInKelvin || 0, color: s.color, mode, sections: sections.slice(0, SECTIONS) };
}

/** What `want` is missing in `got`, or null when the lamp is back as it was. Sections count only in colour mode. */
export function difference(want: Before, got: Before): string | null {
  const parts: string[] = [];
  if (want.on !== got.on) parts.push(`on ${got.on}, was ${want.on}`);
  if (want.brightness !== got.brightness) parts.push(`brightness ${got.brightness}, was ${want.brightness}`);
  if (want.kelvin !== got.kelvin) parts.push(`kelvin ${got.kelvin}, was ${want.kelvin}`);
  if (want.mode[0] !== got.mode[0]) parts.push(`mode ${got.mode[0]}, was ${want.mode[0]}`);
  else if (want.mode[0] === COLOR_MODE && !want.kelvin && JSON.stringify(want.sections) !== JSON.stringify(got.sections)) parts.push('section colours differ');
  return parts.length ? parts.join('; ') : null;
}

/** Whether the lamp is as a timer leaves it (lit in plain colour with no blue in it, which is all a timer paints). */
export const showsTimer = (s: Before): boolean =>
  s.on && !s.kelvin && s.mode[0] === COLOR_MODE && s.sections.every(([, , , blue]) => blue === 0);

const looks = ({ color: { r, g, b }, colorTemInKelvin: k }: Pick<LanStatus, 'color' | 'colorTemInKelvin'>): string => [r, g, b, k].join();

export class GoveeLamp {
  /** He changed the lamp while it was ours: turned it off, or gave it a colour. */
  taken = false;
  private client: mqtt.MqttClient | null = null;
  private creds: any;
  private target = { device: '', topic: '' };
  private waiting: { cmd: string; done: (reply: any) => void }[] = [];
  private on = false;

  private lan: GoveeLan | null = null;
  /** Whole-lamp colours the lamp can report while it is ours: the one it had when lit, which painting sections leaves, and
   *  every colour painted, since an MQTT status read, by anyone, makes it report the first section's. */
  private ours = new Set<string>();

  /** `atHome`: this machine is on the lamp's own network, so commands go straight to it. */
  constructor(private light: string, private atHome = false) {}

  /** The lamp's own id and MQTT topic, from the light inventory. */
  async find(): Promise<void> {
    const { data, error } = await getClient().from('govee_devices').select('device_id, iot_topic').eq('key', this.light).single();
    if (error) throw new Error(`could not look up ${this.light}: ${error.message}`);
    if (!data.iot_topic) throw new Error(`no MQTT topic for ${this.light}: iot_topic is empty`);
    this.target = { device: data.device_id, topic: data.iot_topic };
  }

  async open(): Promise<void> {
    await this.find();
    this.creds = JSON.parse(process.env.GOVEE_IOT_JSON || readFileSync(join(homedir(), '.config/govee/iot.json'), 'utf8'));
    this.taken = this.on = false;
    this.ours.clear();
    const lan = this.atHome ? GoveeLan.find(this.target.device).catch((e) => { this.leaveLan(e); return undefined; }) : undefined;
    this.client = await mqtt.connectAsync(`mqtts://${this.creds.endpoint}:8883`, {
      clientId: `AP/${this.creds.account_id}/${Math.random().toString(16).slice(2, 18)}`,
      cert: this.creds.cert_pem, key: this.creds.key_pem, protocolVersion: 4, connectTimeout: 10_000, reconnectPeriod: 2_000,
    });
    // A dropped connection is retried by the client; a lamp that stays unreachable fails its next command.
    this.client.on('error', (e) => console.warn(`[timer-lamp] MQTT: ${e.message}`));
    this.client.on('message', (_t, buf) => this.hear(buf.toString()));
    await this.client.subscribeAsync(this.creds.account_topic);
    const found = await lan;
    if (found === null) this.leaveLan(new Error('the lamp did not answer a scan'));
    this.lan = found ?? null;
  }

  close(): void { this.client?.end(true); this.client = null; }

  /** Every lamp's replies, to anyone's commands, come to the one account topic. A reply carries the newest transaction
   *  the lamp was sent, whoever sent it, so replies are matched by command. `turn` is answered with a `status`. */
  hear(raw: string): void {
    let m: any;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.device !== this.target.device) return;
    if (m.cmd === 'colorwc' && !this.waiting.some((w) => w.cmd === 'colorwc')) this.taken = true;
    if (m.cmd === 'status' && m.state) {
      if (m.state.onOff === 0 && this.on) this.taken = true;
      this.on = m.state.onOff === 1;
    }
    const i = this.waiting.findIndex((w) => w.cmd === m.cmd || (w.cmd === 'turn' && m.cmd === 'status'));
    if (i >= 0) this.waiting.splice(i, 1)[0].done(m);
  }

  private send(cmd: string, data?: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.client) return reject(new Error('the lamp connection is closed'));
      const w = { cmd, done: (m: any) => { clearTimeout(t); m.state?.result === 0 ? reject(new Error(`the lamp refused ${cmd}`)) : resolve(m); } };
      const t = setTimeout(() => { this.waiting.splice(this.waiting.indexOf(w), 1); reject(new Error(`the lamp did not answer ${cmd} within ${ACK_MS / 1000}s`)); }, ACK_MS);
      this.waiting.push(w);
      this.client.publish(this.target.topic, JSON.stringify({ msg: {
        cmd, ...(data ? { data } : {}), cmdVersion: cmd === 'status' ? 2 : 0, transaction: `v_${Date.now()}000000`,
        type: cmd === 'status' ? 0 : 1, accountTopic: this.creds.account_topic } }));
    });
  }

  /** Every command here sets an absolute value, so one that got no answer is safe to send again. */
  private async sure(cmd: string, data?: unknown): Promise<any> {
    for (let n = 1; ; n++) {
      try { return await this.send(cmd, data); }
      catch (e: any) { if (n === 3) throw e; console.log(`[timer-lamp] ${e.message}; sending it again`); }
    }
  }

  async status(): Promise<Before> { return parseStatus(await this.sure('status')); }

  /** Commands in order. Over the home network each is checked against a reading of the lamp; when it does not answer there,
   *  the rest of this show goes by MQTT. MQTT answers can take two seconds, so those are sent together, except `turn` off:
   *  setting the brightness turns the lamp on, and the lamp does not keep to the order sent, so off waits for the others. */
  private async apply(...cmds: [string, any][]): Promise<void> {
    if (this.lan) {
      try { for (const [cmd, data] of cmds) await this.direct(this.lan, cmd, data); return; }
      catch (e: any) { this.leaveLan(e); }
    }
    const off = (c: [string, any]) => c[0] === 'turn' && c[1].val === 0;
    await Promise.all(cmds.filter((c) => !off(c)).map(([cmd, data]) => this.sure(cmd, data)));
    for (const [cmd, data] of cmds.filter(off)) await this.sure(cmd, data);
  }

  private leaveLan(e: Error): void {
    console.error(`[timer-lamp] over the home network: ${e.message}; going through Govee's servers`);
    this.lan = null;
  }

  private async direct(lan: GoveeLan, cmd: string, data: any): Promise<void> {
    const value = data.val;
    for (let n = 0; n < 3; n++) {
      await lan.send(cmd, value === undefined ? data : { value });
      for (const until = Date.now() + TAKE_MS; Date.now() < until;) {
        const s = await lan.status();
        if (s && (cmd !== 'turn' || s.onOff === value) && (cmd !== 'brightness' || s.brightness === value)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error(`the lamp did not take ${cmd}`);
  }

  /** Over the home network the lamp is read first: off, or another colour, is him taking it, by whatever route he did. */
  async paint(frame: Rgb[]): Promise<void> {
    if (this.lan) {
      try {
        const s = await this.lan.status() ?? await this.lan.status();
        if (!s) throw new Error('the lamp did not answer');
        if (s.onOff === 0 || !this.ours.has(looks(s))) { this.taken = true; return; }
        this.own(frame);
        return await this.lan.send('ptReal', { command: colorPackets(frame) });
      } catch (e: any) { this.leaveLan(e); }
    }
    await this.sure('ptReal', { command: colorPackets(frame) });
  }

  private own(frame: Rgb[]): void { for (const [r, g, b] of frame) this.ours.add(looks({ color: { r, g, b }, colorTemInKelvin: 0 })); }

  /** On, at full brightness, showing `frame`. */
  async start(frame: Rgb[]): Promise<void> {
    await this.apply(['turn', { val: 1 }],
      ['ptReal', { command: [...colorPackets(frame), ...brightnessPackets(Array(SECTIONS).fill(100))] }],
      ['brightness', { val: 100 }]);
    this.own(frame);
    const s = await this.lan?.status();
    if (s) this.ours.add(looks(s));
  }

  /** Back to how it was, read back from the lamp, sections included. */
  async restore(b: Before): Promise<void> {
    let wrong: string | null = null;
    for (let n = 0; n < 2; n++) {
      this.on = false;                                // its going off now is ours
      await this.apply(
        b.kelvin ? ['colorwc', { color: b.color, colorTemInKelvin: b.kelvin }]
          : b.mode[0] === COLOR_MODE ? ['ptReal', { command: [
            ...colorPackets(b.sections.map(([, r, g, bl]) => [r, g, bl])), ...brightnessPackets(b.sections.map(([p]) => p))] }]
          : ['ptReal', { command: [packet(0x33, 5, ...b.mode)] }],   // a scene or music mode, by its own packet
        ['brightness', { val: b.brightness }], ['turn', { val: b.on ? 1 : 0 }]);
      wrong = difference(b, await this.status());
      if (!wrong) return;
    }
    throw new Error(`the lamp did not go back to how it was: ${wrong}`);
  }
}
