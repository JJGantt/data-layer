/**
 * A Govee lamp straight over the home network, as its LAN API has it: JSON over UDP, found by a multicast scan, commands
 * to port 4003, every answer to port 4002. Commands are never acknowledged; `devStatus` is a real reading of the lamp
 * (power, brightness, whole-lamp colour, never the sections), answered in about 70 ms.
 */
import { createSocket } from 'node:dgram';

const GROUP = '239.255.255.250', SCAN_PORT = 4001, ANSWER_PORT = 4002, COMMAND_PORT = 4003;
const SCAN_MS = 2_500, ANSWER_MS = 700;

export type LanStatus = { onOff: number; brightness: number; color: { r: number; g: number; b: number }; colorTemInKelvin: number };

export class GoveeLan {
  private turn: Promise<unknown> = Promise.resolve();
  constructor(private ip: string, private ports = { command: COMMAND_PORT, answer: ANSWER_PORT }) {}

  /** The lamp with this device id, or null when it does not answer a scan: one is often missed, so it is repeated. */
  static async find(device: string, at = { group: GROUP, scan: SCAN_PORT, answer: ANSWER_PORT, ms: SCAN_MS }): Promise<GoveeLan | null> {
    const d = await ask({ cmd: 'scan', data: { account_topic: 'reserve' } }, at.group, at.scan, at.answer, at.ms,
      (m) => m.cmd === 'scan' && m.data?.device === device, 400);
    return d ? new GoveeLan(d.ip) : null;
  }

  send(cmd: string, data: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = createSocket('udp4');
      s.on('error', (e) => { s.close(); reject(e); });
      s.send(JSON.stringify({ msg: { cmd, data } }), this.ports.command, this.ip, (e) => { s.close(); e ? reject(e) : resolve(); });
    });
  }

  /** Every answer comes to the one port, so reads take turns. */
  status(): Promise<LanStatus | null> {
    const next = this.turn.then(() => ask({ cmd: 'devStatus', data: {} }, this.ip, this.ports.command, this.ports.answer, ANSWER_MS, (m) => m.cmd === 'devStatus'));
    this.turn = next.catch(() => {});
    return next;
  }
}

/** Ask, and answer the data of the first reply `want` takes; null once `ms` is up. */
function ask(msg: unknown, ip: string, port: number, answerPort: number, ms: number, want: (m: any) => boolean, every = 0): Promise<any> {
  return new Promise((resolve, reject) => {
    const s = createSocket({ type: 'udp4', reuseAddr: true });
    let again: NodeJS.Timeout | undefined;
    const end = (f: () => void) => { clearTimeout(t); clearInterval(again); s.close(); f(); };
    const t = setTimeout(() => end(() => resolve(null)), ms);
    s.on('error', (e) => end(() => reject(e)));
    s.on('message', (buf) => {
      let m: any;
      try { m = JSON.parse(buf.toString()).msg; } catch { return; }
      if (m && want(m)) end(() => resolve(m.data));
    });
    s.bind(answerPort, () => {
      const go = () => s.send(JSON.stringify({ msg }), port, ip);
      go();
      if (every) again = setInterval(go, every);
    });
  });
}
