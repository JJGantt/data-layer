// The weigh-ins the trend counts (view weight_trend, migration 00414): one a day, the first, and a scale reading only
// from 4am to 2pm. The dates are far from any real reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const counted = (rows) => withRollback(async (c) => {
  for (const [date, time, lbs, source] of rows)
    await c.query('insert into weight_log (date, weight_lbs, logged_at, source) values ($1, $2, $3, $4)', [date, lbs, `${date}T${time}:00`, source]);
  const { rows: got } = await c.query("select weight_lbs from weight_trend where date like '1990-%' order by date");
  return got.map((r) => Number(r.weight_lbs));
});

test('the first reading of a day counts', async () =>
  assert.deepEqual(await counted([['1990-01-01', '07:00', 180, 'withings'], ['1990-01-01', '07:05', 181, 'withings']]), [180]));

test('a scale reading after midnight or from 2pm on is an evening one, and the morning weigh-in keeps its place', async () => {
  assert.deepEqual(await counted([['1990-01-01', '00:30', 186, 'withings'], ['1990-01-01', '07:00', 180, 'withings']]), [180]);
  assert.deepEqual(await counted([['1990-01-01', '03:59', 186, 'withings'], ['1990-01-02', '14:00', 186, 'withings']]), []);
  assert.deepEqual(await counted([['1990-01-01', '04:00', 180, 'withings'], ['1990-01-02', '13:59', 181, 'withings']]), [180, 181]);
});

test('one he said counts whatever the hour', async () =>
  assert.deepEqual(await counted([['1990-01-01', '00:30', 180, 'manual'], ['1990-01-02', '20:00', 181, 'manual']]), [180, 181]));
