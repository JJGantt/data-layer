/**
 * The apartment's thermostat (meross MTS300, a heat pump with electric aux heat). Two routes, one set
 * of rules (`run`): LOCAL Matter from a machine at home (`thermostat`), and the meross cloud from
 * anywhere (`cloud`), which homeRequests.ask uses when neither the Pi nor the Mac answers.
 *
 * Each machine that answers is its own Matter administrator (its own fabric, its keys in
 * MATTER_STORAGE, default ~/data/matter), so the Pi and the Mac never share a session. Only a machine
 * on the home network can reach it, so the `thermostat` tool goes through home_requests
 * (homeRequests.ts): data-http on the Pi answers, the Mac's home agent is the fallback.
 *
 * The controller starts on the first request (on the Pi, when data-http starts) and stays up for the life of the process, keeping one
 * CASE session to the device (no subscription: every request reads what it needs). Each write is read
 * back and compared before it is reported done.
 *
 * Adding another administrator (the Mac, Apple Home) needs no meross app: `share` opens a commissioning
 * window from a machine that is already one and answers with the pairing code (bin/thermostat).
 */
import os from 'node:os';
import path from 'node:path';
import { ValidationError } from './helpers.js';

export const OPS = ['status', 'mode', 'set', 'fan'] as const;
export type Op = typeof OPS[number];

export const MODES = ['off', 'heat', 'cool', 'auto'] as const;
export type Mode = typeof MODES[number];
const MODE_CODE: Record<Mode, number> = { off: 0, auto: 1, cool: 3, heat: 4 };
const MODE_NAME: Record<number, string> = { 0: 'off', 1: 'auto', 3: 'cool', 4: 'heat', 5: 'emergency heat', 7: 'fan only' };

// FanControl on this device has fanModeSequence 5 (Off/High): Off lets the fan run only with heating
// or cooling, High forces it on.
export const FANS = ['auto', 'on'] as const;
export type Fan = typeof FANS[number];
const FAN_CODE: Record<Fan, number> = { auto: 0, on: 3 };

// Cluster and attribute ids (Matter 1.3): Thermostat 0x0201 on endpoint 1, humidity 0x0405 on
// endpoint 1, FanControl 0x0202 on endpoint 2.
const TH = 0x0201, HUM = 0x0405, FAN = 0x0202;
const A = { local: 0, cool: 17, heat: 18, minHeat: 21, maxHeat: 22, minCool: 23, maxCool: 24, deadband: 25, mode: 28, running: 41 } as const;

/** °F to the device's unit, hundredths of a degree Celsius, at the half degree it will store: a raw value
 *  compared with a stored one would break the dead band by rounding alone. */
export const toCenti = (f: number) => Math.round(((f - 32) * 5 / 9) * 2) * 50;
/** Hundredths of a °C to whole °F, the way the thermostat's own screen shows it. */
export const toF = (centi: number) => Math.round(centi / 100 * 9 / 5 + 32);

export type State = {
  mode: number; running: { heat?: boolean; cool?: boolean; fan?: boolean; heatStage2?: boolean; coolStage2?: boolean };
  local: number | null; humidity: number | null; heat: number; cool: number; fan: number;
  minHeat: number; maxHeat: number; minCool: number; maxCool: number; deadband: number;
};

export function describe(s: State): string {
  const r = s.running || {};
  const doing = [r.heat && (r.heatStage2 ? 'heating (with aux heat)' : 'heating'), r.cool && (r.coolStage2 ? 'cooling (stage 2)' : 'cooling'),
    r.fan && !r.heat && !r.cool && 'fan running'].filter(Boolean).join(', ') || 'idle';
  const set = s.mode === 4 ? `heat to ${toF(s.heat)}°F` : s.mode === 3 ? `cool to ${toF(s.cool)}°F`
    : s.mode === 1 ? `keep between ${toF(s.heat)}°F and ${toF(s.cool)}°F` : `setpoints heat ${toF(s.heat)}°F, cool ${toF(s.cool)}°F`;
  return [
    `Mode ${MODE_NAME[s.mode] ?? `unknown (${s.mode})`}, ${set}. Now ${doing}.`,
    `Inside ${s.local === null ? 'unknown' : `${(s.local / 100 * 9 / 5 + 32).toFixed(1)}°F`}${s.humidity === null ? '' : `, humidity ${Math.round(s.humidity / 100)}%`}.`,
    `Fan ${s.fan === 0 ? 'auto' : 'on'}.`,
  ].join('\n');
}

export type Args = { mode?: string; temp?: number; heat?: number; cool?: number; fan?: string };

/** What a `set` call writes, in hundredths of °C, or an error a person can act on. Pure, so the rules
 *  (which setpoint `temp` means, the limits, the dead band in auto) are tested without a device. */
export function plan(s: State, a: Args): { heat?: number; cool?: number } {
  let heat = a.heat, cool = a.cool;
  if (a.temp !== undefined) {
    if (heat !== undefined || cool !== undefined) throw new ValidationError('give `temp`, or `heat`/`cool`, not both');
    if (s.mode === 4) heat = a.temp;
    else if (s.mode === 3) cool = a.temp;
    else throw new ValidationError(`the thermostat is in ${MODE_NAME[s.mode] ?? 'an unknown'} mode, so \`temp\` does not say which setpoint: give \`heat\` or \`cool\``);
  }
  if (heat === undefined && cool === undefined) throw new ValidationError('nothing to set: give `temp`, `heat` or `cool` in °F');
  const out: { heat?: number; cool?: number } = {};
  const check = (f: number, lo: number, hi: number, which: string) => {
    if (!Number.isFinite(f)) throw new ValidationError(`${which} must be a number of °F`);
    const c = toCenti(f);
    if (c < lo || c > hi) throw new ValidationError(`${which} ${f}°F is outside what the thermostat allows (${toF(lo)}-${toF(hi)}°F)`);
    return c;
  };
  if (heat !== undefined) out.heat = check(heat, s.minHeat, s.maxHeat, 'heat');
  if (cool !== undefined) out.cool = check(cool, s.minCool, s.maxCool, 'cool');
  const h = out.heat ?? s.heat, c = out.cool ?? s.cool;
  // The device holds cool at least `deadband` above heat and can refuse a setpoint that breaks it. Both
  // named: say so. One named: the other moves just clear of it.
  const gap = s.deadband * 10;
  if (c - h < gap) {
    if (out.heat !== undefined && out.cool !== undefined)
      throw new ValidationError(`cool must be at least ${(s.deadband / 10 * 9 / 5).toFixed(1)}°F above heat`);
    if (out.cool !== undefined) out.heat = Math.max(s.minHeat, c - gap);
    else out.cool = Math.min(s.maxCool, h + gap);
  }
  return out;
}

/** The writes for a plan, in the order that keeps the pair valid in between: raising heat means cool goes first. */
export function writes(p: { heat?: number; cool?: number }, before: State): Array<['heat' | 'cool', number]> {
  const order: Array<'heat' | 'cool'> = p.heat !== undefined && p.heat > before.heat ? ['cool', 'heat'] : ['heat', 'cool'];
  return order.filter((k) => p[k] !== undefined).map((k) => [k, p[k]!]);
}

/** The error for a change the device did not take: its own status, and the state it was in. */
export function refused(e: any, before: State, statusName?: string): Error {
  const code = typeof e?.code === 'number' ? ` [status ${statusName ?? 'unknown'} 0x${e.code.toString(16)}]` : '';
  return new Error(`${e?.message || e}${code}; before it: mode ${MODE_NAME[before.mode] ?? before.mode}, heat ${before.heat}, cool ${before.cool}, dead band ${before.deadband * 10} (hundredths of °C)`, { cause: e });
}

// ---- the device ----

let ctl: Promise<{ controller: any; node: any; ic: any; clusters: any }> | null = null;

function storage() { return process.env.MATTER_STORAGE || path.join(os.homedir(), 'data', 'matter'); }

/** What the Matter library is told before it starts. This runs inside data-http and the home agent: the library
 *  must not take over the process. By default it traps SIGTERM/SIGINT (closing itself and leaving the process
 *  running, so systemd has to SIGKILL it and every later request fails), sets the exit code and catches
 *  unhandled errors. */
export function matterVars(vars: { set(name: string, value: any): void }): void {
  vars.set('storage.path', storage());
  vars.set('runtime.signals', false);
  vars.set('runtime.exitcode', false);
  vars.set('runtime.unhandlederrors', false);
}

async function controller() {
  const { Environment, Logger } = await import('@matter/main');
  // The library's warnings and errors reach console.warn / console.error, which the ops reporter
  // forwards; its INFO chatter (every session, every read) stays out of the journal. Its one routine
  // warning, that the controller's own BasicInformation uses placeholder values, is about this side,
  // not the thermostat.
  Logger.level = process.env.MATTER_LOG_LEVEL || 'warn';
  Logger.facilityLevels = { BasicInformationServer: 'error' };
  const { CommissioningController } = await import('@project-chip/matter.js');
  const env = Environment.default;
  matterVars(env.vars);
  const c = new CommissioningController({ environment: { environment: env, id: 'home' }, autoConnect: false, adminFabricLabel: `Home system (${os.hostname().split('.')[0]})` });
  await c.start();
  return c;
}

async function connect() {
  const c = await controller();
  const ids = c.getCommissionedNodes();
  if (!ids.length) throw new Error(`this machine is not a Matter administrator of the thermostat (no node in ${storage()}); add it with bin/thermostat (README § The thermostat)`);
  const node = await c.getNode(ids[0]);
  node.connect({ autoSubscribe: false });
  await new Promise<void>((resolve, reject) => {
    if (node.initialized) return resolve();
    const t = setTimeout(() => reject(new Error('the thermostat did not answer within 20s')), 20_000);
    node.events.initialized.on(() => { clearTimeout(t); resolve(); });
  });
  const clusters = await import('@matter/main/clusters');
  return { controller: c, node, ic: node.getInteractionClient(), clusters };
}

async function device() {
  ctl ??= connect();
  try { return await ctl; } catch (e) { ctl = null; throw e; }
}

async function read(): Promise<State> {
  const { node } = await device();
  const ic = await node.getInteractionClient();
  const rows = await ic.getMultipleAttributes({ attributes: [
    { endpointId: 1, clusterId: TH }, { endpointId: 1, clusterId: HUM, attributeId: 0 }, { endpointId: 2, clusterId: FAN, attributeId: 0 },
  ] });
  const v = (cluster: number, attr: number) => rows.find((r: any) => r.path.clusterId === cluster && r.path.attributeId === attr)?.value;
  const s: State = {
    mode: v(TH, A.mode), running: v(TH, A.running) ?? {}, local: v(TH, A.local) ?? null, humidity: v(HUM, 0) ?? null,
    heat: v(TH, A.heat), cool: v(TH, A.cool), fan: v(FAN, 0),
    minHeat: v(TH, A.minHeat), maxHeat: v(TH, A.maxHeat), minCool: v(TH, A.minCool), maxCool: v(TH, A.maxCool), deadband: v(TH, A.deadband) ?? 0,
  };
  if (typeof s.mode !== 'number' || typeof s.heat !== 'number' || typeof s.cool !== 'number')
    throw new Error(`the thermostat answered without its mode or setpoints: ${JSON.stringify(rows.map((r: any) => r.path.attributeId))}`);
  return s;
}

async function write(cluster: 'thermostat' | 'fan', attr: string, value: number) {
  const { node, clusters } = await device();
  const ep = node.getDeviceById(cluster === 'fan' ? 2 : 1);
  const client = ep?.getClusterClient(cluster === 'fan' ? clusters.FanControl.Cluster : clusters.Thermostat.Cluster);
  if (!client) throw new Error(`the thermostat has no ${cluster} cluster`);
  try { await client.attributes[attr].set(value); }
  catch (e: any) { e.message = `${e.message}, writing ${attr} = ${value}`; throw e; }
}

/** How a route reaches the device: the local Matter one (this machine is an administrator) or the
 *  meross cloud (anywhere). `thermostat()` holds the rules and the read-back, once, for both. */
type Route = {
  read(): Promise<State>;
  mode(m: Mode): Promise<void>;
  fan(f: Fan): Promise<void>;
  /** The setpoints `plan` chose, in hundredths of °C; `before` for the write order. */
  setpoints(p: { heat?: number; cool?: number }, before: State): Promise<void>;
};

const matter: Route = {
  read,
  mode: (m) => write('thermostat', 'systemMode', MODE_CODE[m]),
  fan: (f) => write('fan', 'fanMode', FAN_CODE[f]),
  async setpoints(p, before) {
    for (const [k, v] of writes(p, before)) await write('thermostat', k === 'heat' ? 'occupiedHeatingSetpoint' : 'occupiedCoolingSetpoint', v);
  },
};

/** A change, whose failure is reported with the device's status and the state it was made from. */
async function change(before: State, f: () => Promise<void>): Promise<void> {
  try { await f(); } catch (e: any) {
    const { Status } = await import('@matter/main/types');
    throw refused(e, before, Status[e?.code]);
  }
}

async function run(route: Route, op: Op, a: Args): Promise<string> {
  const before = await route.read();
  if (op === 'status') return describe(before);
  if (op === 'mode') {
    const m = a.mode as Mode;
    if (!MODES.includes(m)) throw new ValidationError(`mode must be one of ${MODES.join(', ')}`);
    await change(before, () => route.mode(m));
    const after = await route.read();
    if (after.mode !== MODE_CODE[m]) throw new Error(`the thermostat still reports ${MODE_NAME[after.mode] ?? after.mode} after being set to ${m}`);
    return describe(after);
  }
  if (op === 'fan') {
    const f = a.fan as Fan;
    if (!FANS.includes(f)) throw new ValidationError(`fan must be one of ${FANS.join(', ')}`);
    await change(before, () => route.fan(f));
    const after = await route.read();
    if (after.fan !== FAN_CODE[f]) throw new Error(`the fan still reports mode ${after.fan} after being set to ${f}`);
    return describe(after);
  }
  const p = plan(before, a);
  await change(before, () => route.setpoints(p, before));
  const after = await route.read();
  for (const k of ['heat', 'cool'] as const) if (p[k] !== undefined && toF(after[k]) !== toF(p[k]!))
    throw new Error(`the ${k} setpoint reads ${toF(after[k])}°F after being set to ${toF(p[k]!)}°F`);
  const named = a.temp === undefined ? (['heat', 'cool'] as const).filter((k) => a[k] !== undefined) : [before.mode === 4 ? 'heat' : 'cool'];
  const moved = (['heat', 'cool'] as const).filter((k) => p[k] !== undefined && !named.includes(k));
  return describe(after) + moved.map((k) => `\nThe ${k} setpoint moved to ${toF(after[k])}°F: cool must stay above heat.`).join('');
}

/** Over local Matter, from a machine on the home network (homeRequests.ts runs it on the Pi or the Mac). */
export const thermostat = (op: Op, a: Args = {}) => run(matter, op, a);

/** Through the meross cloud, from anywhere: the route when no machine at home answers (homeRequests.ask). */
export const cloud = (op: Op, a: Args = {}) => run(meross, op, a);

// ---- the meross cloud route (merossCloud.ts) ----
//
// The device's own namespace, Appliance.Control.Thermostat.ModeC: mode 0 off, 1 heat, 2 cool, 3 auto;
// targetTemp {heat, cold} in hundredths of °C; fan fMode 0 auto, 1 on, with speed 0-3; `work` 1 manual,
// 2 following the meross schedule; `more` hStatus/cStatus/fStatus/aStatus (heating, cooling, fan,
// auxiliary heat running) and humi in tenths of %. Codes as krahabb/meross_lan defines them, checked
// against the Matter route reading the same device.

const NS = 'Appliance.Control.Thermostat.ModeC';
const CLOUD_TO_MATTER_MODE: Record<number, number> = { 0: 0, 1: 4, 2: 3, 3: 1 };
const CLOUD_MODE: Record<Mode, number> = { off: 0, heat: 1, cool: 2, auto: 3 };
// ModeC carries no limits; these are the device's own, as its Matter attributes report them.
const LIMITS = { minHeat: 500, maxHeat: 3400, minCool: 600, maxCool: 3500, deadband: 10 };

/** A ModeC channel as the State the Matter route reads. Pure, so the mapping is tested without a device. */
export function fromModeC(c: any): State {
  const more = c.more || {};
  return {
    mode: CLOUD_TO_MATTER_MODE[c.mode] ?? -1,
    running: { heat: !!more.hStatus, cool: !!more.cStatus, fan: !!more.fStatus, heatStage2: !!more.aStatus },
    local: typeof c.currentTemp === 'number' ? c.currentTemp : null,
    humidity: typeof more.humi === 'number' ? more.humi * 10 : null,
    heat: c.targetTemp?.heat, cool: c.targetTemp?.cold, fan: c.fan?.fMode ? FAN_CODE.on : FAN_CODE.auto,
    ...LIMITS,
  };
}

async function modeC(method: 'GET' | 'SET', ch: Record<string, unknown>) {
  const { request } = await import('./merossCloud.js');
  const r = await request(method, NS, { control: [{ channel: 0, ...ch }] });
  return r?.control?.[0];
}

const meross: Route = {
  async read() {
    const c = await modeC('GET', {});
    if (!c || typeof c.mode !== 'number' || typeof c.targetTemp?.heat !== 'number' || typeof c.targetTemp?.cold !== 'number')
      throw new Error(`the thermostat answered the meross cloud without its mode or setpoints: ${JSON.stringify(c)}`);
    return fromModeC(c);
  },
  mode: async (m) => { await modeC('SET', { mode: CLOUD_MODE[m] }); },
  fan: async (f) => { await modeC('SET', { fan: f === 'on' ? { fMode: 1, speed: 3 } : { fMode: 0, speed: 0 } }); },
  // One message sets both, and `work` manual takes it off the meross schedule, as its app does.
  setpoints: async (p) => {
    const targetTemp: Record<string, number> = {};
    if (p.heat !== undefined) targetTemp.heat = p.heat;
    if (p.cool !== undefined) targetTemp.cold = p.cool;
    await modeC('SET', { work: 1, targetTemp });
  },
};

/** Open a 15-minute commissioning window from this machine, for another administrator (the Mac, Apple
 *  Home) to join. Answers with the manual and QR pairing codes. */
export async function share(): Promise<{ manualPairingCode: string; qrPairingCode: string }> {
  const { node } = await device();
  return node.openEnhancedCommissioningWindow(900);
}

/** Join the thermostat as an administrator from this machine, with a code from `share` (or the meross
 *  app's "Share with pairing code"). The device must be on this machine's network. */
export async function commission(code: string): Promise<string> {
  const { ManualPairingCodeCodec } = await import('@matter/main/types');
  const { GeneralCommissioning } = await import('@matter/main/clusters');
  const c = await controller();
  const { shortDiscriminator, passcode } = ManualPairingCodeCodec.decode(code.replace(/\D/g, ''));
  const id = await c.commissionNode({
    commissioning: { regulatoryLocation: GeneralCommissioning.RegulatoryLocationType.IndoorOutdoor, regulatoryCountryCode: 'XX' },
    discovery: { identifierData: { shortDiscriminator }, discoveryCapabilities: { onIpNetwork: true } },
    passcode,
  });
  await c.close();
  return String(id);
}

/** The administrators the thermostat has (fabric labels), read from this machine. */
export async function fabrics(): Promise<string[]> {
  const { node, clusters } = await device();
  const oc = node.getRootClusterClient(clusters.OperationalCredentials.Cluster);
  const list = await oc.attributes.fabrics.get(true, false);
  const supported = await oc.attributes.supportedFabrics.get();
  return [...list.map((f: any) => `#${f.fabricIndex} ${f.label || '(no label)'} vendor ${f.vendorId}`), `(${list.length} of ${supported} slots used)`];
}

/** Connect now rather than on the first request; a failure is reported and the next request retries. */
export function warm() { device().catch((e) => console.error(`[thermostat] cannot connect: ${e.message || e}`)); }

export async function close() { if (ctl) { const { controller } = await ctl; ctl = null; await controller.close(); } }
