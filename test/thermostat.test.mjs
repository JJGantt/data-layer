// thermostat.plan: which setpoint a request writes, the device limits and the auto dead band.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, toCenti, toF } from '../dist/thermostat.js';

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
