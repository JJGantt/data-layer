// Finding the lamp in the light inventory (src/goveeLamp.ts find), against the columns the migrations give the table.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fakeRest } from './fakeRest.mjs';

const db = await fakeRest({ govee_devices: 'key' });
const { GoveeLamp } = await import('../dist/goveeLamp.js');
after(() => db.close());

const dir = new URL('../supabase/migrations/', import.meta.url);
const sql = readdirSync(dir).sort().map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
const created = /create table if not exists govee_devices \(([^;]*)\);/.exec(sql)[1];
db.columns.govee_devices = [
  ...[...created.matchAll(/^\s+(\w+) /gm)].map((m) => m[1]),
  ...[...sql.matchAll(/alter table govee_devices add column if not exists (\w+)/g)].map((m) => m[1]),
];
const row = { key: 'floor_lamp', device_id: 'AA:BB', iot_topic: 'GD/x' };

test('the lamp is found by its key, with its id and topic', async () => {
  db.tables.govee_devices = [{ key: 'hall', device_id: 'CC', iot_topic: 'GD/y' }, row];
  const lamp = new GoveeLamp('floor_lamp');
  await lamp.find();
  assert.deepEqual(lamp.target, { device: 'AA:BB', topic: 'GD/x' });
});
test('a lamp with no topic, and one not in the inventory, each say which it is', async () => {
  db.tables.govee_devices = [{ ...row, iot_topic: null }];
  await assert.rejects(new GoveeLamp('floor_lamp').find(), /no MQTT topic for floor_lamp: iot_topic is empty/);
  await assert.rejects(new GoveeLamp('gone').find(), /could not look up gone/);
});
