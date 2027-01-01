// thermostat.plan: which setpoint a request writes, the device limits and the auto dead band; and the
// cloud route's reading of the device's own ModeC message as the state the Matter route reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, writes, refused, toCenti, toF, fromModeC, describe, matterVars } from '../dist/thermostat.js';

// As the MTS300 reports itself: limits 5-34 °C heat, 6-35 °C cool, dead band 1.0 °C (10 = 0.1 °C units).
const base = { running: {}, local: 2400, humidity: 5800, fan: 0, heat: 1800, cool: 2450,
  minHeat: 500, maxHeat: 3400, minCool: 600, maxCool: 3500, deadband: 10 };

test('°F round-trips through the device unit at whole degrees', () => {
  for (let f = 45; f <= 90; f++) assert.equal(toF(toCenti(f)), f);
  // The device keeps half degrees Celsius; its 24.5 °C still reads as the 76 °F he set.
  assert.equal(toF(2450), 76);
});

test('temp means the setpoint of the mode it is in', () => {
  assert.deepEqual(plan({ ...base, mode: 4 }, { temp: 70 }), { heat: toCenti(70) });
  assert.deepEqual(plan({ ...base, mode: 3 }, { temp: 74 }), { cool: toCenti(74) });
  assert.throws(() => plan({ ...base, mode: 1 }, { temp: 72 }), /give `heat` or `cool`/);
  assert.throws(() => plan({ ...base, mode: 0 }, { temp: 72 }), /give `heat` or `cool`/);
  assert.throws(() => plan({ ...base, mode: 4 }, { temp: 70, heat: 70 }), /not both/);
});

test('heat and cool are written as given, inside the device limits', () => {
  assert.deepEqual(plan({ ...base, mode: 1 }, { heat: 68, cool: 76 }), { heat: toCenti(68), cool: toCenti(76) });
  assert.throws(() => plan({ ...base, mode: 4 }, { heat: 95 }), /outside what the thermostat allows/);
  assert.throws(() => plan({ ...base, mode: 3 }, { cool: 40 }), /outside/);
  assert.throws(() => plan({ ...base, mode: 4 }, {}), /nothing to set/);
});

test('both setpoints named closer than the dead band are refused', () => {
  assert.throws(() => plan({ ...base, mode: 1 }, { heat: 72, cool: 72 }), /at least 1.8°F above heat/);
  assert.ok(plan({ ...base, mode: 1 }, { heat: 72, cool: 74 }));
});

test('one setpoint that crosses the other moves the other out of its way, in an order the device accepts', () => {
  // A device that refuses any write leaving cool less than the dead band above heat, and keeps half degrees.
  const apply = (s, a) => {
    const d = { ...s };
    for (const [k, v] of writes(plan(s, a), s)) {
      const next = { ...d, [k]: v };
      assert.ok(next.cool - next.heat >= 100, `refused ${k} ${v} with heat ${d.heat}, cool ${d.cool}`);
      d[k] = Math.round(v / 50) * 50;
    }
    return [toF(d.heat), toF(d.cool)];
  };
  const s = { ...base, mode: 0, heat: 2350, cool: 2450 };   // heat 74, cool 76
  assert.deepEqual(apply(s, { cool: 73 }), [72, 73]);
  assert.deepEqual(apply({ ...s, mode: 3 }, { temp: 73 }), [72, 73]);
  assert.deepEqual(apply({ ...s, mode: 4 }, { temp: 78 }), [78, 80]);
  assert.deepEqual(plan(s, { cool: 76 }), { cool: toCenti(76) });   // no conflict: the other is left alone
  for (let f = 43; f <= 95; f++) assert.equal(apply(s, { cool: f })[1], f);
  for (let f = 41; f <= 93; f++) assert.equal(apply(s, { heat: f })[0], f);
});

test('a refused write reports the device status and the state it was made from', () => {
  const e = refused(Object.assign(new Error('Error setting attribute 1/513/17'), { code: 0x87 }), { ...base, mode: 0 }, 'ConstraintError');
  assert.match(e.message, /1\/513\/17 \[status ConstraintError 0x87\]; before it: mode off, heat 1800, cool 2450, dead band 100/);
});

test('a ModeC reading from the cloud is the same state the Matter route reads', () => {
  // The same device at the same moment, through both routes: cool to 73 °F, cooling, 74.3 °F, 58 %.
  const modeC = { channel: 0, mode: 2, work: 1, targetTemp: { heat: 1800, cold: 2300 }, fan: { fMode: 0, speed: 0, hTime: 99999 },
    sensorTemp: 2350, currentTemp: 2350, more: { cStatus: 1, hStatus: 0, fStatus: 1, aStatus: 0, hdStatus: 0, humi: 576 } };
  const s = fromModeC(modeC);
  assert.equal(describe(s), 'Mode cool, cool to 73°F. Now cooling.\nInside 74.3°F, humidity 58%.\nFan auto.');
  assert.deepEqual([0, 1, 2, 3].map((mode) => fromModeC({ ...modeC, mode }).mode), [0, 4, 3, 1]);   // off, heat, cool, auto
  assert.equal(fromModeC({ ...modeC, fan: { fMode: 1, speed: 0 } }).fan, 3);
  assert.equal(describe(fromModeC({ ...modeC, mode: 1, more: { ...modeC.more, cStatus: 0, hStatus: 1, aStatus: 1 } })).split('\n')[0],
    'Mode heat, heat to 64°F. Now heating (with aux heat).');
  // The same limits the Matter route reads, so `plan` refuses the same things on either route.
  assert.throws(() => plan(s, { temp: 99 }), /outside what the thermostat allows/);
});

test('the Matter library started with our settings leaves SIGTERM, SIGINT and unhandled errors to the process', async () => {
  const { Environment, RuntimeService } = await import('@matter/main');
  const { ProcessManager } = await import('@matter/nodejs');
  const events = ['SIGTERM', 'SIGINT', 'SIGUSR2', 'uncaughtExceptionMonitor', 'unhandledRejection', 'exit'];
  const count = () => events.map((e) => process.listenerCount(e));
  // Run as the library does: a manager made over the settings, then the runtime starting work.
  const started = async (configure) => {
    const env = new Environment('test', Environment.default);
    configure(env.vars);
    const before = count(), manager = new ProcessManager(env), runtime = env.get(RuntimeService);
    runtime.started?.emit?.();
    const added = count().map((n, i) => n - before[i]);
    manager.close?.();
    return added;
  };
  const quiet = await started(matterVars);
  assert.deepEqual(quiet, events.map(() => 0));
  // And the same start with the settings on does trap them, so the reading above means something.
  const loud = await started((v) => { for (const k of ['signals', 'exitcode', 'unhandlederrors']) v.set(`runtime.${k}`, true); });
  assert.ok(loud[0] > 0, `SIGTERM not trapped with runtime.signals on: ${loud}`);
});
